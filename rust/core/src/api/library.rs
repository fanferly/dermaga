// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The server list, groups, settings, trusted keys, bookmarks, import and export.

use super::{arg, id_list, lock, object, text, App, Dialog, Pending, Source, INVALID, UNAVAILABLE};
use crate::oldimport::Old;
use crate::store::Object;
use crate::{exchange, importers, js, paths, Result};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;

const MAX_MTPUTTY: u64 = 20 * 1024 * 1024;
const MAX_MOVES: usize = 20;
/* Folders and programs are only ever set by this program. */
const OWN_SETTINGS: [&str; 10] = [
    "lastDownloadDir",
    "lastLocalDir",
    "localDirs",
    "editor",
    "editorPath",
    "lastUpdateCheck",
    "skippedVersion",
    "lastUpdateDir",
    "lastShell",
    "networkKeys",
];

fn done<T>(r: Result<T>) -> Result<Value> {
    r.map(|_| Value::Null)
}

/* reg.exe by its full path; a missing key gives ''. */
#[cfg(windows)]
pub(crate) fn reg(args: &[&str]) -> Result<String> {
    use std::os::windows::process::CommandExt;
    const NO_WINDOW: u32 = 0x0800_0000;
    let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| "C:\\Windows".into());
    let out = std::process::Command::new(root.join("System32").join("reg.exe"))
        .args(args)
        .creation_flags(NO_WINDOW)
        .output()
        .map_err(|e| e.kind().to_string())?;
    match out.status.code() {
        Some(0) => Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
        Some(1) => Ok(String::new()),
        _ => Err("reg.exe failed".into()),
    }
}

fn putty_query() -> Result<String> {
    #[cfg(windows)]
    return reg(&["query", "HKCU\\Software\\SimonTatham\\PuTTY\\Sessions", "/s"])
        .map_err(|_| "Could not read the PuTTY sessions from the registry.".to_string());
    #[cfg(not(windows))]
    Err("PuTTY sessions can only be read on Windows.".into())
}

/// The whole of a file that is not larger than `max`.
fn read_limited(file: &std::path::Path, max: u64, too_large: &str) -> Result<Vec<u8>> {
    use std::io::Read;
    let fail = |e: std::io::Error| format!("Could not read the file ({})", e.kind());
    if !std::fs::metadata(file).map_err(fail)?.is_file() {
        return Err(too_large.into());
    }
    let mut data = Vec::new();
    std::fs::File::open(file).map_err(fail)?.take(max + 1).read_to_end(&mut data).map_err(fail)?;
    if data.len() as u64 > max {
        return Err(too_large.into());
    }
    Ok(data)
}

/// Written beside the target and then moved over it.
fn write_export(target: &std::path::Path, data: &str) -> Result<()> {
    let mut temporary = target.as_os_str().to_owned();
    temporary.push(format!(".{}.tmp", js::new_id()));
    let temporary = PathBuf::from(temporary);
    let written = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&temporary)?;
        file.write_all(data.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temporary, target)
    })();
    written.map_err(|e| {
        let _ = std::fs::remove_file(&temporary);
        format!("Could not write the file ({})", e.kind())
    })
}

impl App {
    pub(crate) fn library(&self, channel: &str, args: &[Value]) -> Result<Value> {
        let a = |i| arg(args, i);
        match channel {
            "app:info" => Ok(self.info()),
            /* Asked for after the list is on screen: the first question to the system can be slow. */
            "secrets:available" => Ok(self.secrets.available().into()),
            "startup:info" => Ok(self.cfg.host.startup_info()),
            "hostkeys:list" => Ok(self.hostkeys.list()),
            /* Only the very entry the window showed: the server and its fingerprint must both match. */
            "hostkeys:remove" => Ok(self.hostkeys.remove_entry(text(a(0), 300)?, text(a(1), 100)?)?.into()),
            "netkeys:list" => Ok(lock(&self.store).network_keys().into()),
            "netkeys:remove" => {
                let wanted = text(a(0), 4096)?;
                let mut store = lock(&self.store);
                let mut all = store.network_keys();
                let before = all.len();
                all.retain(|p| p != wanted);
                if all.len() != before {
                    store.set_settings(object(&json!({ "networkKeys": all }))?)?;
                }
                Ok(Value::Null)
            }
            "servers:list" => Ok(self.server_list()),
            "server:save" => self.save_server(a(0), a(1)),
            "server:remove" => {
                let id = text(a(0), 64)?;
                lock(&self.store).remove_servers(&[id.to_string()])?;
                done(self.secrets.remove(id, None))
            }
            "servers:remove" => {
                let gone = id_list(a(0))?;
                lock(&self.store).remove_servers(&gone)?;
                for id in &gone {
                    self.secrets.remove(id, None)?;
                }
                Ok(Value::Null)
            }
            "server:favorite" => done(lock(&self.store).set_favorite(text(a(0), 64)?, *a(1) == true)),
            "items:move" => {
                let items = object(a(0))?;
                let list = |k: &str| id_list(items.get(k).unwrap_or(&Value::Null));
                let parent = match a(1) {
                    Value::Null => None,
                    v => Some(text(v, 64)?),
                };
                let undo = lock(&self.store).move_items(&list("servers")?, &list("folders")?, parent)?;
                let (servers, folders) = undo.counts();
                let token = js::new_id();
                let mut moves = lock(&self.moves);
                moves.push((token.clone(), undo));
                if moves.len() > MAX_MOVES {
                    moves.remove(0);
                }
                Ok(json!({ "token": token, "servers": servers, "folders": folders }))
            }
            "items:undo" => {
                let token = text(a(0), 64)?;
                let undo = {
                    let mut moves = lock(&self.moves);
                    let at = moves.iter().position(|(t, _)| t == token).ok_or("This move can no longer be undone")?;
                    moves.remove(at).1
                };
                Ok(lock(&self.store).undo_move(&undo)?.into())
            }
            "server:duplicate" => self.duplicate(text(a(0), 64)?),
            "folder:save" => self.save_folder(a(0)),
            "folder:remove" => done(lock(&self.store).remove_folder(text(a(0), 64)?)),
            "settings:set" => {
                let mut patch = object(a(0))?.clone();
                for key in OWN_SETTINGS {
                    patch.shift_remove(key);
                }
                let saved = lock(&self.store).set_settings(&patch)?;
                self.apply_concurrency();
                Ok(saved.into())
            }
            "dialog:keyfile" => {
                let picked = self.cfg.host.open_file(Dialog { title: "Select private key file", default_path: None, filters: vec![] });
                Ok(picked.map_or(Value::Null, |p| p.to_string_lossy().into_owned().into()))
            }
            "import:putty" => {
                let parsed = importers::parse_reg_query(&putty_query()?);
                Ok(self.preview("PuTTY", parsed.items, parsed.skipped, Source::List))
            }
            "import:wsl" => Err("WSL connections come in a later version".into()),
            "import:mtputty" => self.import_mtputty(),
            "import:file" => self.import_file(),
            "import:dermaga" => self.import_old(),
            "import:apply" => self.import_apply(a(0), a(1), a(2), *a(3) == true),
            "export:connections" => self.export(*a(0) == true, a(1), a(2)),
            "bookmarks:get" => {
                let key = self.place_key(a(0))?;
                Ok(lock(&self.store).places(&key))
            }
            "bookmarks:add" => {
                let folder = text(a(1), 32_000)?;
                let key = self.place_key(a(0))?;
                let folder = if a(0).is_null() {
                    self.local.check(folder, false)?
                } else if folder.starts_with('/') && crate::js::len(folder) <= 4096 {
                    folder.to_string()
                } else {
                    return Err("Invalid folder".into());
                };
                done(lock(&self.store).add_bookmark(&key, &folder))
            }
            /* Not checked as a folder: one that is kept is only ever taken off the list. */
            "bookmarks:remove" => {
                let key = self.place_key(a(0))?;
                done(lock(&self.store).remove_bookmark(&key, text(a(1), 32_000)?))
            }
            "clipboard:read" => Ok(self.cfg.host.clipboard_read().into()),
            _ => Err(UNAVAILABLE.into()),
        }
    }

    fn server_list(&self) -> Value {
        let mut data = lock(&self.store).list();
        for server in data["servers"].as_array_mut().into_iter().flatten() {
            let (password, passphrase) = self.secrets.has(server["id"].as_str().unwrap_or(""));
            server["hasPassword"] = password.into();
            server["hasPassphrase"] = passphrase.into();
        }
        data
    }

    fn save_server(&self, input: &Value, secret: &Value) -> Result<Value> {
        let mut input = object(input)?.clone();
        let empty = Object::new();
        let extra = if js::truthy(Some(secret)) { object(secret)? } else { &empty };
        let given = |k: &str| extra.get(k).map(|v| text(v, 4096)).transpose();
        let (password, passphrase) = (given("password")?, given("passphrase")?);
        if js::truthy(input.get("id")) {
            text(&input["id"], 64)?;
        } else {
            input.shift_remove("id");
        }
        let saved = lock(&self.store).save_server(&input.into())?;
        let of = |k: &str| saved.get(k).and_then(Value::as_str).unwrap_or("");
        let (id, auth) = (of("id"), of("auth"));
        for (kind, method, value, forget) in
            [("password", "password", password, "forgetPassword"), ("passphrase", "key", passphrase, "forgetPassphrase")]
        {
            if auth != method || extra.get(forget) == Some(&Value::Bool(true)) {
                self.secrets.remove(id, Some(kind))?;
            } else if let Some(value) = value.filter(|v| !v.is_empty()) {
                self.secrets.set(id, kind, value)?;
            }
        }
        Ok(id.into())
    }

    fn duplicate(&self, id: &str) -> Result<Value> {
        let copy = {
            let mut store = lock(&self.store);
            let mut source = store.server(id).ok_or("Server not found")?;
            source.shift_remove("id");
            let name = format!("{} (copy)", source.get("name").and_then(Value::as_str).unwrap_or(""));
            source.insert("name".into(), js::head(&name, 200).into());
            store.save_server(&source.into())?
        };
        let new = copy.get("id").and_then(Value::as_str).unwrap_or("");
        self.secrets.copy(id, new)?;
        /* The window says which saved secrets went along. */
        let (password, passphrase) = self.secrets.has(new);
        Ok(json!({ "id": new, "hasPassword": password, "hasPassphrase": passphrase }))
    }

    fn save_folder(&self, f: &Value) -> Result<Value> {
        let f = object(f)?;
        let mut out = Object::new();
        let existing = js::truthy(f.get("id"));
        if existing {
            out.insert("id".into(), text(&f["id"], 64)?.into());
        }
        if !existing || f.contains_key("name") {
            out.insert("name".into(), text(f.get("name").unwrap_or(&Value::Null), 200)?.into());
        }
        let parent = match f.get("parentId") {
            v if js::truthy(v) => text(v.unwrap_or(&Value::Null), 64)?.into(),
            _ => Value::Null,
        };
        out.insert("parentId".into(), parent);
        if let Some(color) = f.get("color") {
            out.insert("color".into(), text(color, 20)?.into());
        }
        Ok(lock(&self.store).save_folder(&out.into())?.into())
    }

    /* ---------- import and export ---------- */
    fn preview(&self, name: &str, items: Vec<Value>, skipped: usize, source: Source) -> Value {
        let existing = lock(&self.store).list()["servers"].as_array().cloned().unwrap_or_default();
        /* The old version marks its own duplicates, by id as well. */
        let mut items = match &source {
            Source::Old(_) => items,
            _ => importers::mark_duplicates(&items, &existing),
        };
        /* The window is told which key files are refused; the refusal itself is at import:apply. */
        if !matches!(source, Source::Old(_)) {
            for item in &mut items {
                if item["keyPath"].as_str().is_some_and(|p| !p.is_empty() && paths::is_network_path(p, cfg!(windows))) {
                    item["networkKey"] = true.into();
                }
            }
        }
        let token = js::new_id();
        let shown = json!({ "token": token, "source": name, "skipped": skipped, "items": items });
        *lock(&self.pending) = Some(Pending { token, items, source });
        shown
    }

    fn import_mtputty(&self) -> Result<Value> {
        let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| self.cfg.host.home_dir());
        let picked = self.cfg.host.open_file(Dialog {
            title: "Select the MTPuTTY configuration or export file",
            default_path: Some(base.join("TTYPlus").join("mtputty.xml")),
            filters: vec![("MTPuTTY XML", vec!["xml"]), ("All files", vec!["*"])],
        });
        let Some(file) = picked else { return Ok(Value::Null) };
        let data = read_limited(&file, MAX_MTPUTTY, "The file is too large to be an MTPuTTY configuration.")?;
        let putty = if cfg!(windows) { importers::parse_reg_query(&putty_query().unwrap_or_default()).by_name } else { Default::default() };
        let parsed = importers::parse_mtputty(&importers::decode_text(&data), &putty);
        if parsed.nodes == 0 {
            return Err("No MTPuTTY entries were found in this file.".into());
        }
        Ok(self.preview("MTPuTTY", parsed.items, parsed.skipped, Source::List))
    }

    fn import_file(&self) -> Result<Value> {
        let picked = self.cfg.host.open_file(Dialog {
            title: "Select a Dermaga connections file",
            default_path: None,
            filters: vec![("Dermaga connections", vec!["json"]), ("All files", vec!["*"])],
        });
        let Some(file) = picked else { return Ok(Value::Null) };
        let data = read_limited(&file, exchange::MAX_BYTES, "The file is too large to be a connections file.")?;
        let parsed = exchange::parse_exchange(&String::from_utf8_lossy(&data))?;
        let (items, skipped, secrets) = (parsed.items.clone(), parsed.skipped, parsed.envelope.is_some());
        let mut shown = self.preview("Dermaga file", items, skipped, Source::File(Box::new(parsed)));
        shown["hasSecrets"] = secrets.into();
        Ok(shown)
    }

    fn import_old(&self) -> Result<Value> {
        let dir = self.cfg.old_dir.as_deref().filter(|d| crate::oldimport::present(d)).ok_or("No Dermaga data was found.")?;
        let old = Old::read(dir)?;
        let items = old.preview(&lock(&self.store));
        let (skipped, readable) = (old.skipped(), self.cfg.unprotect.is_some());
        let mut shown = self.preview("Dermaga (this computer)", items, skipped, Source::Old(Box::new(old)));
        /* The window offers a "Passwords" tick, or says why there is none. */
        shown["fromDermaga"] = json!({ "passwords": readable && self.secrets.available(), "readable": readable });
        Ok(shown)
    }

    /// `password`: a string to restore the passwords (empty for those of the Electron version),
    /// or null to import without. `include_keys`: the user allowed key files and legacy settings.
    fn import_apply(&self, token: &Value, indexes: &Value, password: &Value, include_keys: bool) -> Result<Value> {
        const EXPIRED: &str = "The import preview has expired";
        /* Taken out, so that a second click cannot run it again. */
        let pending = {
            let mut slot = lock(&self.pending);
            if slot.as_ref().is_none_or(|p| token.as_str() != Some(&p.token)) {
                return Err(EXPIRED.into());
            }
            slot.take().ok_or(EXPIRED)?
        };
        let indexes = indexes.as_array().ok_or(EXPIRED)?;
        let mut seen = std::collections::HashSet::new();
        let chosen: Vec<usize> = indexes
            .iter()
            .filter_map(|i| i.as_u64().and_then(|i| usize::try_from(i).ok()))
            .filter(|i| *i < pending.items.len() && seen.insert(*i))
            .collect();
        let items: Vec<Value> =
            chosen.iter().map(|i| importers::restrict_import(&pending.items[*i], include_keys, cfg!(windows))).collect();
        match &pending.source {
            Source::List => {
                let added = lock(&self.store).import_servers(&items, &Object::new())?;
                Ok(json!({ "servers": added.iter().flatten().count(), "passwords": 0 }))
            }
            Source::File(parsed) => {
                let password = match password {
                    Value::String(_) => Some(text(password, 1024)?),
                    _ => None,
                };
                let applied = exchange::apply_import(parsed, &items, password, &mut lock(&self.store), &self.secrets);
                match applied {
                    Ok((servers, passwords)) => Ok(json!({ "servers": servers, "passwords": passwords })),
                    Err(e) => {
                        /* A wrong file password leaves the dialog open for another try. */
                        lock(&self.pending).get_or_insert(pending);
                        Err(e)
                    }
                }
            }
            Source::Old(old) => {
                let unprotect = self.cfg.unprotect.filter(|_| password.is_string());
                let out = old.apply(&chosen, unprotect, &mut lock(&self.store), &self.secrets, &self.hostkeys)?;
                Ok(json!({
                    "servers": out.servers,
                    "passwords": out.passwords,
                    "existing": out.existing,
                    "unreadable": out.unreadable,
                    "hostKeys": out.host_keys,
                    "differing": out.differing,
                }))
            }
        }
    }

    /// The window only says whether to include passwords; they are read and encrypted here.
    /// `only`: the ids of the servers to export, or nothing for all of them.
    fn export(&self, include: bool, password: &Value, only: &Value) -> Result<Value> {
        let all = lock(&self.store).list();
        let data = match only {
            Value::Null => all,
            v => exchange::select_servers(&all, &id_list(v)?),
        };
        let count = data["servers"].as_array().map_or(0, Vec::len);
        if !only.is_null() && count == 0 {
            return Err("None of the chosen servers is still there".into());
        }
        let secrets = if include { Some(exchange::collect_secrets(&data, &self.secrets)?) } else { None };
        let password = if include { text(password, 1024).map_err(|_| INVALID)? } else { "" };
        let content = exchange::build_export(&data, secrets.as_ref(), password)?;
        let picked = self.cfg.host.save_file(Dialog {
            title: "Export connections",
            default_path: Some(self.cfg.host.documents_dir().join("dermaga-connections.json")),
            filters: vec![("Dermaga connections", vec!["json"])],
        });
        let Some(target) = picked else { return Ok(Value::Null) };
        write_export(&target, &content)?;
        Ok(json!({ "servers": count, "passwords": secrets.map_or(0, |s| s.len()) }))
    }
}
