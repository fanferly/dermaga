// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The panel of this computer and editing in external programs (src/main.js).

use super::work::{names, remote_dir, server_of};
use super::{arg, lock, text, App, Dialog, INVALID};
use crate::edit::{self, Edits, Outside, Request};
use crate::{editors, paths, Result};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/* A drive that no longer answers must not leave the panel waiting. */
const START_FOLDER_WAIT: Duration = Duration::from_secs(5);

impl App {
    /* ---------- the panel of this computer ---------- */
    pub(super) async fn computer(self: &Arc<Self>, channel: &str, args: &[Value]) -> Result<Value> {
        let a = |i| arg(args, i);
        match channel {
            "local:roots" => {
                let host = &self.cfg.host;
                let places: Vec<Value> =
                    [("Desktop", host.desktop_dir()), ("Documents", host.documents_dir()), ("Downloads", host.downloads_dir())]
                        .into_iter()
                        .filter(|(_, p)| !p.as_os_str().is_empty() && p.is_dir())
                        .map(|(name, path)| json!({ "name": name, "path": path.to_string_lossy() }))
                        .collect();
                Ok(json!({ "drives": self.local.drives().await, "places": places }))
            }
            "local:list" => self.list_local(a(0), a(1), a(2)).await,
            "local:mkdir" => {
                self.local.mkdir(text(a(0), 32_000)?, text(a(1), 255)?).await?;
                Ok(Value::Null)
            }
            "local:rename" => {
                self.local.rename(text(a(0), 32_000)?, text(a(1), 4096)?, text(a(2), 255)?).await?;
                Ok(Value::Null)
            }
            "local:trash" => {
                let host = self.cfg.host.clone();
                self.local.trash(text(a(0), 32_000)?, &names(a(1))?, move |p| host.trash(p)).await?;
                Ok(Value::Null)
            }
            "local:reveal" => {
                let name = match a(1) {
                    Value::Null => None,
                    v => Some(text(v, 4096)?),
                };
                self.reveal(self.local.shown(text(a(0), 32_000)?, name)?).await?;
                Ok(Value::Null)
            }
            "local:edit" => self.edit_local(a(0), a(1), a(2)).await,
            _ => Err(super::UNAVAILABLE.into()),
        }
    }

    async fn list_local(self: &Arc<Self>, tab: &Value, dir: &Value, typed: &Value) -> Result<Value> {
        let owner = match tab {
            Value::Null => None,
            v if v == "" => None,
            v => Some(self.tab(v)?),
        };
        let server_id = owner.as_ref().and_then(|t| t.server_id.clone());
        let listed = if dir.is_null() {
            let home = self.cfg.host.home_dir().to_string_lossy().into_owned();
            /* Beside a local terminal the panel starts where the shell does. */
            let mut candidates = Vec::new();
            if owner.as_ref().is_none_or(|t| t.shell.is_none()) {
                let store = lock(&self.store);
                let settings = store.settings();
                let with_server = server_id.as_ref().and_then(|id| settings.get("localDirs")?.get(id)?.as_str());
                candidates.extend(with_server.map(String::from));
                candidates.push(store.setting_str("lastLocalDir").to_string());
            }
            candidates.push(home);
            candidates.retain(|c| !c.is_empty());
            let mut found = None;
            for (i, candidate) in candidates.iter().enumerate() {
                let listing = self.local.list(candidate, false);
                found = if i + 1 < candidates.len() {
                    tokio::time::timeout(START_FOLDER_WAIT, listing).await.ok().and_then(|l| l.ok())
                } else {
                    listing.await.ok()
                };
                if found.is_some() {
                    break;
                }
            }
            found.ok_or("Cannot open the home folder")?
        } else {
            self.local.list(text(dir, 32_000)?, *typed == true).await?
        };
        let path = listed["path"].clone();
        let mut store = lock(&self.store);
        let mut patch = Map::new();
        patch.insert("lastLocalDir".into(), path.clone());
        if let Some(server) = server_id {
            let mut dirs = store.settings().get("localDirs").and_then(Value::as_object).cloned().unwrap_or_default();
            dirs.insert(server, path);
            patch.insert("localDirs".into(), dirs.into());
        }
        store.set_settings(&patch)?;
        Ok(listed)
    }

    /* ---------- editors ---------- */
    async fn found_editors() -> Result<Vec<(&'static str, String)>> {
        tokio::task::spawn_blocking(editors::find).await.map_err(|_| "Could not look for editors".to_string())
    }

    async fn choose_program(self: &Arc<Self>) -> Result<Option<String>> {
        let filters = if cfg!(windows) { vec![("Programs", vec!["exe"])] } else { vec![] };
        let default_path = std::env::var_os("ProgramFiles").map(PathBuf::from);
        let dialog = Dialog { title: "Choose an editor", default_path, filters };
        let host = self.cfg.host.clone();
        let picked = tokio::task::spawn_blocking(move || host.open_file(dialog)).await.map_err(|_| "Could not show the dialog")?;
        let Some(program) = picked.map(|p| p.to_string_lossy().into_owned()) else { return Ok(None) };
        editors::check_program(&program)?;
        Ok(Some(program))
    }

    /* The choice is "default", a known editor or "choose". The page never names a program. */
    async fn pick_program(self: &Arc<Self>, choice: &Value) -> Result<Option<String>> {
        let program = if choice == "choose" {
            self.choose_program().await?
        } else {
            let found = Self::found_editors().await?;
            let (setting, own) = {
                let store = lock(&self.store);
                (store.setting_str("editor").to_string(), store.setting_str("editorPath").to_string())
            };
            match editors::pick(text(choice, 20)?, &found, &setting, &own)? {
                Some(program) => Some(program),
                None if choice == "default" => self.choose_program().await?,
                None => None,
            }
        };
        if let Some(program) = &program {
            editors::check_program(program)?;
        }
        Ok(program)
    }

    /* The editor gets the file itself; it is never opened or run by the system. */
    async fn edit_local(self: &Arc<Self>, dir: &Value, name: &Value, choice: &Value) -> Result<Value> {
        let (dir, name) = (text(dir, 32_000)?, text(name, 4096)?);
        let (path, size) = self.local.file(dir, name).await?;
        let Some(program) = self.pick_program(choice).await? else { return Ok(Value::Null) };
        let head = tokio::task::spawn_blocking(move || {
            use std::io::Read;
            let mut head = Vec::new();
            std::fs::File::open(path)?.take(8192).read_to_end(&mut head)?;
            Ok::<_, std::io::Error>(head)
        })
        .await
        .map_err(|_| format!("Cannot read {name}"))?
        .map_err(|e| format!("Cannot read {name}: {}", crate::disk::reason(&e)))?;
        let (binary, large) = (edit::looks_binary(&head), size > edit::LARGE);
        if binary || large {
            let data = json!({ "name": name, "size": size, "binary": binary, "large": large });
            if self.ask("", "edit-open", data).await != Value::Bool(true) {
                return Ok(Value::Null);
            }
        }
        /* The question may have stayed open for a while. */
        let (path, _) = self.local.file(dir, name).await?;
        editors::launch(&program, &path)?;
        Ok(true.into())
    }

    /* ---------- editing server files ---------- */
    pub(super) fn edits(self: &Arc<Self>) -> Arc<Edits> {
        self.edits
            .get_or_init(|| {
                let (connect, ask, trash, changed) =
                    (Arc::downgrade(self), Arc::downgrade(self), self.cfg.host.clone(), Arc::downgrade(self));
                /* How each edit stood: its last upload and its state. */
                let stood = std::sync::Mutex::new(HashMap::<String, (Value, Value)>::new());
                Edits::new(
                    self.cfg.data_dir.join("edit"),
                    Outside {
                        connect: Arc::new(move |target, tab| {
                            let app = connect.upgrade();
                            Box::pin(async move { app.ok_or("The program is closing")?.edit_channel(target, tab).await })
                        }),
                        ask: Arc::new(move |tab, kind, data| {
                            let app = ask.upgrade();
                            Box::pin(async move {
                                match app {
                                    Some(app) => app.ask(tab.as_deref().unwrap_or(""), kind, data).await,
                                    None => Value::Null,
                                }
                            })
                        }),
                        trash: Arc::new(move |path| trash.trash(path)),
                        changed: Arc::new(move |list| {
                            if let Some(app) = changed.upgrade() {
                                for (name, server, ok) in ended_edits(&mut lock(&stood), &list) {
                                    let (done, failed) = if ok { (vec![name], vec![]) } else { (vec![], vec![name]) };
                                    app.announce(&done, &failed, &server);
                                }
                                app.emit("edit:update", vec![list.into()]);
                            }
                        }),
                    },
                )
            })
            .clone()
    }

    /* The tab that opened the file, or any connected tab to the very same account. */
    async fn edit_channel(self: &Arc<Self>, target: Value, tab: Option<String>) -> Result<crate::sftp::Sftp> {
        let found = {
            let tabs = lock(&self.tabs);
            let matches = |t: &&Arc<super::sessions::Tab>| t.connected_to(&target);
            tab.as_ref().and_then(|id| tabs.get(id)).filter(matches).or_else(|| tabs.values().find(matches)).cloned()
        };
        let found = found.ok_or("Not connected. Connect to the server, then press Retry.")?;
        Ok(server_of(&found).await?.sftp)
    }

    pub(super) fn refuse_edited(&self, tab: &super::sessions::Tab, source: &str) -> Result<()> {
        if self.edits.get().zip(tab.target()).is_some_and(|(edits, target)| edits.editing(&target, source)) {
            return Err("It is being edited. Press \"Stop editing\" first.".into());
        }
        Ok(())
    }

    /* Leftovers are sorted out first, so that a file is never given a second copy. */
    async fn recovered(self: &Arc<Self>) -> usize {
        let edits = self.edits();
        *self
            .recovery
            .get_or_init(|| async {
                match edits.recover().await {
                    Ok(count) => count,
                    Err(e) => {
                        self.emit("app:notice", vec![format!("Could not check for unfinished edits: {e}").into()]);
                        0
                    }
                }
            })
            .await
    }

    /// Edits that go with a tab: opened from it, or left without a tab and on its account.
    pub(super) fn owned_by(&self, tab: &super::sessions::Tab) -> impl Fn(Option<&str>, &Value) -> bool {
        let open: Vec<String> = lock(&self.tabs).keys().cloned().collect();
        let (id, target) = (tab.id.clone(), tab.target());
        move |owner, of| {
            owner == Some(id.as_str())
                || (owner.is_none_or(|o| !open.iter().any(|t| t == o)) && target.as_ref().is_some_and(|t| edit::same_target(of, t)))
        }
    }

    pub(super) async fn editing(self: &Arc<Self>, channel: &str, args: &[Value]) -> Result<Value> {
        let a = |i| arg(args, i);
        match channel {
            "edit:editors" => {
                let found = Self::found_editors().await?;
                let (setting, own) = {
                    let store = lock(&self.store);
                    (store.setting_str("editor").to_string(), store.setting_str("editorPath").to_string())
                };
                let own = if setting == "custom" { own } else { String::new() };
                let custom = paths::base_name(&own.replace('\\', "/")).to_string();
                let available: Vec<&str> = found.iter().map(|(id, _)| *id).collect();
                let paths: Map<String, Value> = found.iter().map(|(id, p)| (id.to_string(), p.clone().into())).collect();
                Ok(json!({ "available": available, "paths": paths, "default": setting, "custom": custom, "path": own }))
            }
            "edit:set-default" => {
                let patch = if a(0) == "choose" {
                    let Some(program) = self.choose_program().await? else { return Ok(Value::Null) };
                    json!({ "editor": "custom", "editorPath": program })
                } else {
                    let choice = text(a(0), 20)?;
                    if !crate::store::EDITOR_CHOICES.contains(&choice) {
                        return Err(INVALID.into());
                    }
                    json!({ "editor": choice })
                };
                if let Value::Object(patch) = patch {
                    lock(&self.store).set_settings(&patch)?;
                }
                Ok(Value::Null)
            }
            "edit:open" => {
                let tab = self.tab(a(0))?;
                let remote_path = paths::join_remote(remote_dir(a(1))?, text(a(2), 4096)?)?;
                let Some(program) = self.pick_program(a(3)).await? else { return Ok(Value::Null) };
                server_of(&tab).await?;
                self.recovered().await;
                let edits = self.edits();
                let request = Request {
                    tab: tab.id.clone(),
                    target: tab.target().ok_or(INVALID)?,
                    server_name: lock(&tab.state).server.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    remote_path,
                };
                let opened = edits.open(request).await?;
                if opened.is_null() {
                    return Ok(Value::Null);
                }
                editors::launch(&program, &edits.file(opened["id"].as_str().unwrap_or(""))?)?;
                Ok(opened)
            }
            "edit:list" => {
                let recovered = self.recovered().await;
                Ok(json!({ "edits": self.edits().list(), "recovered": recovered }))
            }
            "edit:retry" => {
                self.edits().retry(text(a(0), 64)?)?;
                Ok(Value::Null)
            }
            "edit:stop" => {
                let id = text(a(0), 64)?;
                self.edits().stop(id, *a(1) == true).await
            }
            "edit:show" => {
                let file = self.edits().file(text(a(0), 64)?)?;
                self.reveal(file).await?;
                Ok(Value::Null)
            }
            "edit:unsaved" => {
                let tab = self.tab(a(0))?;
                Ok(self.edits().unsaved(self.owned_by(&tab)).await.into())
            }
            _ => Err(super::UNAVAILABLE.into()),
        }
    }
}

/* The edits that were uploaded, or could not be, since the list was seen last. */
fn ended_edits(stood: &mut HashMap<String, (Value, Value)>, list: &[Value]) -> Vec<(String, String, bool)> {
    let text = |v: &Value| v.as_str().unwrap_or("").to_string();
    let mut ended = Vec::new();
    for edit in list {
        let now = (edit["uploadedAt"].clone(), edit["state"].clone());
        let Some((uploaded, state)) = stood.insert(text(&edit["id"]), now.clone()) else { continue };
        let ok = now.0 != uploaded;
        if ok || (now.1 == "not-uploaded" && state == "uploading") {
            ended.push((text(&edit["name"]), text(&edit["server"]), ok));
        }
    }
    ended
}

#[cfg(test)]
mod tests {
    use super::ended_edits;
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn an_edit_is_told_once_when_it_is_saved_or_cannot_be() {
        let mut stood = HashMap::new();
        let at = |state: &str, uploaded: Option<u64>| {
            vec![json!({ "id": "e1", "name": "app.conf", "server": "web-01", "state": state, "uploadedAt": uploaded })]
        };
        let told = |ok| vec![("app.conf".to_string(), "web-01".to_string(), ok)];
        assert_eq!(ended_edits(&mut stood, &at("uploaded", Some(1))), [], "left from before");
        assert_eq!(ended_edits(&mut stood, &at("uploading", Some(1))), []);
        assert_eq!(ended_edits(&mut stood, &at("uploaded", Some(2))), told(true));
        assert_eq!(ended_edits(&mut stood, &at("uploading", Some(2))), []);
        assert_eq!(ended_edits(&mut stood, &at("not-uploaded", Some(2))), told(false));
        assert_eq!(ended_edits(&mut stood, &at("not-uploaded", Some(2))), []);
    }
}
