// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Servers, groups, settings, bookmarks and recent folders: the rules and the file format
//! of `src/core/store.js`. Fields this program does not know are kept.

use crate::files::{read_json, write_json, Notify};
use crate::{js, Result};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

pub type Object = Map<String, Value>;

pub const COLORS: [&str; 7] = ["orange", "yellow", "green", "teal", "blue", "purple", "pink"];
const COLUMNS: [(&str, &[&str]); 2] =
    [("remote", &["size", "type", "mtime", "mode", "owner", "group", "link"]), ("local", &["size", "type", "mtime"])];
pub const MAX_BOOKMARKS: usize = 50;
pub const MAX_ALL_BOOKMARKS: usize = 200;
pub const MAX_RECENT: usize = 5;
pub(crate) const EDITOR_CHOICES: [&str; 9] =
    ["auto", "notepad++", "notepad", "gedit", "gnome-text-editor", "kate", "mousepad", "code", "custom"];

pub fn default_settings() -> Object {
    let Value::Object(map) = json!({
        "fontSize": 14, "sidebarWidth": 260, "panelWidth": 380, "panelOpen": true, "showHidden": false, "followTerminal": true, "lastDownloadDir": "",
        "localOpen": false, "localShowHidden": false, "localSplit": 0.5, "termHeight": 260, "lastLocalDir": "", "localDirs": {}, "editor": "auto", "editorPath": "",
        "sidebarCollapsed": false, "updateCheck": true, "lastUpdateCheck": 0, "skippedVersion": "", "lastUpdateDir": "",
        "lastShell": "", "pinLocal": false, "updatePrereleases": true, "networkKeys": [], "columns": {}, "keepDates": true, "bookmarks": {}, "recent": {},
        "splitDirection": "row", "concurrency": 2, "notifyTransfers": true, "activityHeight": 176,
        "tabColors": true, "defaultShell": "", "welcome": true, "altTabs": true
    }) else {
        unreachable!()
    };
    map
}

fn text(v: Option<&Value>, max: usize, label: &str, required: bool) -> Result<String> {
    let v = match v {
        None | Some(Value::Null) => "",
        Some(Value::String(s)) => js::trim(s),
        Some(_) => return Err(format!("{label} must be text")),
    };
    if required && v.is_empty() {
        return Err(format!("{label} is required"));
    }
    if js::len(v) > max {
        return Err(format!("{label} is too long"));
    }
    Ok(v.to_string())
}

pub fn clean_color(v: Option<&Value>) -> &'static str {
    v.and_then(Value::as_str).and_then(|c| COLORS.iter().find(|x| **x == c)).copied().unwrap_or("")
}

/// A distribution name goes to wsl.exe as one argument; it must never look like an option.
pub fn is_distro_name(v: &str) -> bool {
    static NAME: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^[\p{L}\p{N}_](?:[\p{L}\p{N} ._()+-]*[\p{L}\p{N}._()+-])?$").unwrap());
    js::len(v) <= 100 && NAME.is_match(v)
}

pub fn is_wsl_user(v: &str) -> bool {
    static USER: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(r"^[A-Za-z_][A-Za-z0-9_.-]{0,31}\$?$").unwrap());
    USER.is_match(v)
}

fn folder_id(input: &Object) -> Value {
    match input.get("folderId") {
        Some(Value::String(s)) if !s.is_empty() => s.clone().into(),
        _ => Value::Null,
    }
}

fn clean_wsl(input: &Object) -> Result<Object> {
    let distro = text(input.get("distro"), 100, "Distribution", true)?;
    if !is_distro_name(&distro) {
        return Err("Distribution name is not valid".into());
    }
    let username = text(input.get("username"), 33, "User name", false)?;
    if !username.is_empty() && !is_wsl_user(&username) {
        return Err("User name is not valid".into());
    }
    let name = text(input.get("name"), 200, "Name", false)?;
    let mut out = Object::new();
    out.insert("kind".into(), "wsl".into());
    out.insert("distro".into(), distro.clone().into());
    out.insert("name".into(), if name.is_empty() { distro } else { name }.into());
    out.insert("folderId".into(), folder_id(input));
    out.insert("username".into(), username.into());
    out.insert("startDir".into(), text(input.get("startDir"), 2000, "Start folder", false)?.into());
    if input.get("startInTerminal") == Some(&Value::Bool(true)) {
        out.insert("startInTerminal".into(), true.into());
    }
    out.insert("note".into(), text(input.get("note"), 2000, "Note", false)?.into());
    Ok(out)
}

/// The fields a saved connection may have, checked.
pub fn clean_server(input: &Value) -> Result<Object> {
    let input = input.as_object().ok_or("Invalid server")?;
    match input.get("kind") {
        Some(Value::String(k)) if k == "wsl" => return clean_wsl(input),
        Some(Value::String(k)) if k == "ssh" => {}
        None => {}
        Some(_) => return Err("Unknown connection type".into()),
    }
    let host = text(input.get("host"), 255, "Host", true)?;
    if host.chars().any(|c| js::is_space(c) || c < ' ') || host.starts_with('-') {
        return Err("Host is not valid".into());
    }
    let port = match input.get("port") {
        None => 22.0,
        Some(Value::String(s)) if s.is_empty() => 22.0,
        given => js::number(given),
    };
    if !(port.fract() == 0.0 && (1.0..=65535.0).contains(&port)) {
        return Err("Port must be between 1 and 65535".into());
    }
    let username = text(input.get("username"), 200, "User name", false)?;
    if username.chars().any(|c| c < ' ') {
        return Err("User name is not valid".into());
    }
    let auth = match input.get("auth") {
        None => "password",
        Some(Value::String(a)) if ["password", "key", "ask"].contains(&a.as_str()) => a,
        Some(_) => return Err("Unknown authentication type".into()),
    };
    let key_path = text(input.get("keyPath"), 1000, "Key file", false)?;
    if auth == "key" && key_path.is_empty() {
        return Err("Key file is required".into());
    }
    let name = text(input.get("name"), 200, "Name", false)?;
    let mut out = Object::new();
    out.insert("name".into(), if name.is_empty() { host.clone() } else { name }.into());
    out.insert("folderId".into(), folder_id(input));
    out.insert("host".into(), host.into());
    out.insert("port".into(), js::num(port));
    out.insert("username".into(), username.into());
    out.insert("auth".into(), auth.into());
    out.insert("keyPath".into(), key_path.into());
    out.insert("startDir".into(), text(input.get("startDir"), 2000, "Start folder", false)?.into());
    if input.get("startInTerminal") == Some(&Value::Bool(true)) {
        out.insert("startInTerminal".into(), true.into());
    }
    out.insert("legacyAlgorithms".into(), (input.get("legacyAlgorithms") == Some(&Value::Bool(true))).into());
    out.insert("note".into(), text(input.get("note"), 2000, "Note", false)?.into());
    Ok(out)
}

fn clean_columns(input: Option<&Value>) -> Value {
    let mut out = Object::new();
    for (side, ids) in COLUMNS {
        let Some(chosen) = input.and_then(|i| i.get(side)).and_then(Value::as_object) else { continue };
        let mut widths = Object::new();
        for id in ids {
            if let Some(w) = chosen.get("widths").and_then(|w| w.get(*id)).and_then(Value::as_f64) {
                widths.insert((*id).into(), js::num(js::round(w).clamp(40.0, 600.0)));
            }
        }
        let mut side_out = Object::new();
        if let Some(shown) = chosen.get("shown").and_then(Value::as_array) {
            side_out.insert(
                "shown".into(),
                ids.iter().filter(|id| shown.iter().any(|s| s.as_str() == Some(id))).map(|id| Value::from(*id)).collect(),
            );
        }
        side_out.insert("widths".into(), widths.into());
        out.insert(side.into(), side_out.into());
    }
    out.into()
}

pub fn is_kept_path(p: &str) -> bool {
    !p.is_empty() && js::len(p) <= 4096 && !p.contains('\0')
}

fn is_place_key(key: &str) -> bool {
    key == "@local"
        || (!key.is_empty()
            && key.len() <= 64
            && key != "__proto__"
            && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
}

fn clean_places(input: Option<&Value>, max: usize) -> Value {
    let mut out = Object::new();
    for (key, list) in input.and_then(Value::as_object).into_iter().flatten() {
        let Some(list) = list.as_array().filter(|_| is_place_key(key)) else { continue };
        let mut paths: Vec<&str> = Vec::new();
        for p in list.iter().filter_map(Value::as_str).filter(|p| is_kept_path(p)) {
            if !paths.contains(&p) {
                paths.push(p);
            }
        }
        paths.truncate(max);
        if !paths.is_empty() {
            out.insert(key.clone(), paths.into());
        }
    }
    out.into()
}

fn string<'a>(o: &'a Object, key: &str) -> &'a str {
    o.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_data(v: &Value) -> bool {
    let list = |key: &str| v.get(key).and_then(Value::as_array).is_some_and(|a| a.iter().all(Value::is_object));
    v.is_object() && list("folders") && list("servers")
}

#[derive(Debug)]
pub struct Undo {
    parent: Option<String>,
    servers: Vec<(String, Option<String>)>,
    folders: Vec<(String, Option<String>)>,
}

impl Undo {
    pub fn counts(&self) -> (usize, usize) {
        (self.servers.len(), self.folders.len())
    }
}

pub struct Store {
    servers_file: PathBuf,
    settings_file: PathBuf,
    /// The whole of servers.json.
    data: Object,
    settings: Object,
}

impl Store {
    pub fn open(dir: &Path, notify: &Notify) -> Result<Store> {
        let servers_file = dir.join("servers.json");
        let settings_file = dir.join("settings.json");
        let data = match read_json(&servers_file, is_data, notify)? {
            Some(Value::Object(map)) => map,
            _ => json!({ "version": 1, "folders": [], "servers": [] }).as_object().cloned().unwrap_or_default(),
        };
        let mut settings = default_settings();
        if let Some(Value::Object(saved)) = read_json(&settings_file, Value::is_object, notify)? {
            settings.extend(saved);
        }
        if !matches!(settings.get("concurrency").and_then(Value::as_f64), Some(n) if [1.0, 2.0, 3.0, 4.0].contains(&n)) {
            settings.insert("concurrency".into(), 2.into());
        }
        let columns = clean_columns(settings.get("columns"));
        let bookmarks = clean_places(settings.get("bookmarks"), MAX_BOOKMARKS);
        let recent = clean_places(settings.get("recent"), MAX_RECENT);
        settings.insert("columns".into(), columns);
        settings.insert("bookmarks".into(), bookmarks);
        settings.insert("recent".into(), recent);
        Ok(Store { servers_file, settings_file, data, settings })
    }

    fn entries(&self, key: &str) -> &[Value] {
        self.data.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
    }

    fn entries_mut(&mut self, key: &str) -> &mut Vec<Value> {
        let entry = self.data.entry(key).or_insert_with(|| Value::Array(Vec::new()));
        if !entry.is_array() {
            *entry = Value::Array(Vec::new());
        }
        entry.as_array_mut().expect("just made a list")
    }

    fn save(&self) -> Result<()> {
        write_json(&self.servers_file, &Value::Object(self.data.clone()))
    }

    fn write_settings(&self) -> Result<()> {
        write_json(&self.settings_file, &Value::Object(self.settings.clone()))
    }

    fn find(&self, key: &str, id: &str) -> Option<&Object> {
        self.entries(key).iter().filter_map(Value::as_object).find(|e| e.get("id").and_then(Value::as_str) == Some(id))
    }

    fn find_mut(&mut self, key: &str, id: &str) -> Option<&mut Object> {
        self.entries_mut(key).iter_mut().filter_map(Value::as_object_mut).find(|e| e.get("id").and_then(Value::as_str) == Some(id))
    }

    fn folder_exists(&self, id: &str) -> bool {
        self.find("folders", id).is_some()
    }

    /// `{folders, servers}`
    pub fn list(&self) -> Value {
        json!({ "folders": self.entries("folders"), "servers": self.entries("servers") })
    }

    pub fn server(&self, id: &str) -> Option<Object> {
        self.find("servers", id).cloned()
    }

    pub fn server_count(&self) -> usize {
        self.entries("servers").len()
    }

    pub fn save_server(&mut self, input: &Value) -> Result<Object> {
        let mut clean = clean_server(input)?;
        if clean.get("folderId").and_then(Value::as_str).is_some_and(|f| !self.folder_exists(f)) {
            clean.insert("folderId".into(), Value::Null);
        }
        if js::truthy(input.get("id")) {
            let id = input.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let server = self.find_mut("servers", &id).ok_or("Server not found")?;
            if server.get("kind") != clean.get("kind") {
                return Err("The connection type cannot be changed".into());
            }
            server.shift_remove("startInTerminal");
            server.extend(clean);
            let out = server.clone();
            self.save()?;
            return Ok(out);
        }
        let mut server = Object::new();
        server.insert("id".into(), js::new_id().into());
        server.extend(clean);
        self.entries_mut("servers").push(server.clone().into());
        self.save()?;
        Ok(server)
    }

    /// What was kept for a server goes with it.
    fn forget(&mut self, ids: &[String]) -> Result<()> {
        let mut changed = false;
        for map in ["bookmarks", "recent"] {
            if let Some(map) = self.settings.get_mut(map).and_then(Value::as_object_mut) {
                for id in ids {
                    changed |= map.shift_remove(id).is_some();
                }
            }
        }
        if changed {
            self.write_settings()?;
        }
        Ok(())
    }

    pub fn remove_servers(&mut self, ids: &[String]) -> Result<()> {
        self.entries_mut("servers").retain(|s| !s.get("id").and_then(Value::as_str).is_some_and(|id| ids.iter().any(|g| g == id)));
        self.save()?;
        self.forget(ids)
    }

    pub fn set_favorite(&mut self, id: &str, on: bool) -> Result<()> {
        let server = self.find_mut("servers", id).ok_or("Server not found")?;
        if on {
            server.insert("favorite".into(), true.into());
        } else {
            server.shift_remove("favorite");
        }
        self.save()
    }

    /// A group. On an existing one, only what is given changes.
    pub fn save_folder(&mut self, input: &Value) -> Result<Object> {
        if js::truthy(input.get("id")) {
            let id = input.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let name = input.get("name").map(|n| text(Some(n), 100, "Group name", true));
            let folder = self.find_mut("folders", &id).ok_or("Group not found")?;
            if let Some(name) = name {
                folder.insert("name".into(), name?.into());
            }
            if let Some(color) = input.get("color") {
                folder.insert("color".into(), clean_color(Some(color)).into());
            }
            let out = folder.clone();
            self.save()?;
            return Ok(out);
        }
        let mut folder = Object::new();
        folder.insert("id".into(), js::new_id().into());
        folder.insert("name".into(), text(input.get("name"), 100, "Group name", true)?.into());
        let parent = input.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty() && self.folder_exists(p));
        folder.insert("parentId".into(), parent.map_or(Value::Null, Into::into));
        let color = clean_color(input.get("color"));
        if !color.is_empty() {
            folder.insert("color".into(), color.into());
        }
        self.entries_mut("folders").push(folder.clone().into());
        self.save()?;
        Ok(folder)
    }

    /// Contents move up one level, so removing a group never removes servers.
    pub fn remove_folder(&mut self, id: &str) -> Result<()> {
        let Some(folder) = self.find("folders", id) else { return Ok(()) };
        let parent = folder.get("parentId").filter(|p| js::truthy(Some(p))).cloned().unwrap_or(Value::Null);
        self.entries_mut("folders").retain(|f| f.get("id").and_then(Value::as_str) != Some(id));
        for (list, key) in [("folders", "parentId"), ("servers", "folderId")] {
            for entry in self.entries_mut(list).iter_mut().filter_map(Value::as_object_mut) {
                if entry.get(key).and_then(Value::as_str) == Some(id) {
                    entry.insert(key.into(), parent.clone());
                }
            }
        }
        self.save()
    }

    /// Where an entry is, with a parent that no longer exists counted as none.
    fn parent_of(&self, item: &Object, key: &str) -> Option<String> {
        let parent = string(item, key);
        (!parent.is_empty() && self.folder_exists(parent)).then(|| parent.to_string())
    }

    /// Is `id` the group `ancestor` or somewhere inside it?
    fn inside(&self, id: &str, ancestor: &str) -> bool {
        let mut seen = std::collections::HashSet::new();
        let mut at = self.find("folders", id);
        while let Some(f) = at {
            let id = string(f, "id");
            if !seen.insert(id.to_string()) {
                break;
            }
            if id == ancestor {
                return true;
            }
            at = self.find("folders", string(f, "parentId"));
        }
        false
    }

    /// Moves servers and groups into a group, or out of all groups. Nothing moves unless
    /// everything can. Returns what is needed to put it back.
    pub fn move_items(&mut self, servers: &[String], folders: &[String], parent: Option<&str>) -> Result<Undo> {
        if parent.is_some_and(|p| !self.folder_exists(p)) {
            return Err("Group not found".into());
        }
        fn unique(list: &[String]) -> Vec<&str> {
            let mut out: Vec<&str> = Vec::new();
            let mut seen = std::collections::HashSet::new();
            out.extend(list.iter().map(String::as_str).filter(|id| seen.insert(*id)));
            out
        }
        let (groups, items) = (unique(folders), unique(servers));
        if groups.iter().any(|f| self.find("folders", f).is_none()) || items.iter().any(|s| self.find("servers", s).is_none()) {
            return Err("Something to move is no longer there".into());
        }
        if groups.iter().any(|f| parent.is_some_and(|p| self.inside(p, f))) {
            return Err("A group cannot be moved into itself".into());
        }
        /* What is inside a moved group goes along with it. */
        let carried = |store: &Store, id: &Option<String>| id.as_deref().is_some_and(|id| groups.iter().any(|f| store.inside(id, f)));
        let mut undo = Undo { parent: parent.map(String::from), servers: Vec::new(), folders: Vec::new() };
        for (list, ids, key) in [("folders", &groups, "parentId"), ("servers", &items, "folderId")] {
            for id in ids.iter() {
                let Some(item) = self.find(list, id) else { continue };
                let from = self.parent_of(item, key);
                if from == undo.parent || carried(self, &from) {
                    continue;
                }
                if list == "folders" { &mut undo.folders } else { &mut undo.servers }.push((id.to_string(), from));
            }
        }
        let to = parent.map_or(Value::Null, Value::from);
        for (list, moved, key) in [("folders", &undo.folders, "parentId"), ("servers", &undo.servers, "folderId")] {
            for (id, _) in moved {
                if let Some(item) = self.find_mut(list, id) {
                    item.insert(key.into(), to.clone());
                }
            }
        }
        self.save()?;
        Ok(undo)
    }

    fn put_back(&mut self, list: &str, key: &str, id: &str, from: &Option<String>, parent: &Option<String>) -> bool {
        let Some(item) = self.find(list, id) else { return false };
        if self.parent_of(item, key) != *parent || from.as_deref().is_some_and(|f| !self.folder_exists(f)) {
            return false;
        }
        let value = from.clone().map_or(Value::Null, Value::from);
        if let Some(item) = self.find_mut(list, id) {
            item.insert(key.into(), value);
        }
        true
    }

    /// Puts back what `move_items` moved, as far as nothing else has changed since.
    pub fn undo_move(&mut self, undo: &Undo) -> Result<usize> {
        let mut count = 0;
        /* One group may only fit after another is back, and none may end up inside itself. */
        let mut waiting = undo.folders.clone();
        let mut moved = true;
        while moved {
            moved = false;
            let mut still = Vec::new();
            for (id, from) in waiting {
                if from.as_deref().is_some_and(|f| self.inside(f, &id)) {
                    still.push((id, from));
                } else if self.put_back("folders", "parentId", &id, &from, &undo.parent) {
                    moved = true;
                    count += 1;
                }
            }
            waiting = still;
        }
        for (id, from) in &undo.servers {
            count += usize::from(self.put_back("servers", "folderId", id, from, &undo.parent));
        }
        self.save()?;
        Ok(count)
    }

    /// Finds or creates the group at a path of names; only a group made here gets a colour.
    fn folder_at(&mut self, names: &[String], colors: &Object) -> Value {
        let mut parent: Option<String> = None;
        for (i, name) in names.iter().enumerate() {
            let label = js::head(js::trim(name), 100);
            let label = if label.is_empty() { "Folder" } else { label };
            let found = self.entries("folders").iter().filter_map(Value::as_object).find(|f| {
                string(f, "name") == label && f.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) == parent.as_deref()
            });
            parent = Some(match found {
                Some(f) => string(f, "id").to_string(),
                None => {
                    let id = js::new_id();
                    let mut folder = Object::new();
                    folder.insert("id".into(), id.clone().into());
                    folder.insert("name".into(), label.into());
                    folder.insert("parentId".into(), parent.clone().map_or(Value::Null, Value::from));
                    let path = js::stringify(&names[..=i].to_vec().into());
                    let color = clean_color(colors.get(&path));
                    if !color.is_empty() {
                        folder.insert("color".into(), color.into());
                    }
                    self.entries_mut("folders").push(folder.into());
                    id
                }
            });
        }
        parent.map_or(Value::Null, Value::from)
    }

    /// `colors` maps the JSON of a group's path to its colour.
    pub fn ensure_folder(&mut self, names: &[String], colors: &Object) -> Result<()> {
        self.folder_at(names, colors);
        self.save()
    }

    /// Items are server fields with `folderPath: [names]`. Returns for each the new id, or
    /// `None` for one that is not valid and was left out.
    pub fn import_servers(&mut self, items: &[Value], colors: &Object) -> Result<Vec<Option<String>>> {
        let mut added = Vec::new();
        for item in items {
            let Ok(clean) = clean_server(item) else {
                added.push(None);
                continue;
            };
            let names: Vec<String> = item
                .get("folderPath")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|n| n.as_str().map(String::from))
                .collect();
            let id = js::new_id();
            let mut server = Object::new();
            server.insert("id".into(), id.clone().into());
            server.extend(clean);
            let folder = self.folder_at(&names, colors);
            server.insert("folderId".into(), folder);
            self.entries_mut("servers").push(server.into());
            added.push(Some(id));
        }
        self.save()?;
        Ok(added)
    }

    /// Adds a group or a server that keeps the id it has elsewhere. The caller has checked it.
    pub(crate) fn insert(&mut self, list: &str, entry: Object) {
        self.entries_mut(list).push(entry.into());
    }

    pub(crate) fn commit(&mut self) -> Result<()> {
        self.save()?;
        self.write_settings()
    }

    pub(crate) fn folder(&self, id: &str) -> Option<&Object> {
        self.find("folders", id)
    }

    pub(crate) fn folders(&self) -> impl Iterator<Item = &Object> {
        self.entries("folders").iter().filter_map(Value::as_object)
    }

    fn kept(&self, map: &str, key: &str) -> Vec<String> {
        let list = self.settings.get(map).and_then(|m| m.get(key)).and_then(Value::as_array);
        list.into_iter().flatten().filter_map(|p| p.as_str().map(String::from)).collect()
    }

    fn keep(&mut self, map: &str, key: &str, list: Vec<String>) -> Result<()> {
        if let Some(map) = self.settings.get_mut(map).and_then(Value::as_object_mut) {
            if list.is_empty() {
                map.shift_remove(key);
            } else {
                map.insert(key.into(), list.into());
            }
        }
        self.write_settings()
    }

    /// `{bookmarks, recent}` of a server, or of this computer under "@local".
    pub fn places(&self, key: &str) -> Value {
        json!({ "bookmarks": self.kept("bookmarks", key), "recent": self.kept("recent", key) })
    }

    pub fn add_bookmark(&mut self, key: &str, folder: &str) -> Result<()> {
        let mut list = self.kept("bookmarks", key);
        if !is_kept_path(folder) {
            return Err("This folder cannot be bookmarked".into());
        }
        if list.iter().any(|p| p == folder) {
            return Ok(());
        }
        let all: usize = self
            .settings
            .get("bookmarks")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(_, l)| l.as_array())
            .map(Vec::len)
            .sum();
        if list.len() >= MAX_BOOKMARKS || all >= MAX_ALL_BOOKMARKS {
            return Err("There is no room for more bookmarks. Remove some first.".into());
        }
        list.push(folder.to_string());
        self.keep("bookmarks", key, list)
    }

    pub fn remove_bookmark(&mut self, key: &str, folder: &str) -> Result<()> {
        let mut list = self.kept("bookmarks", key);
        list.retain(|p| p != folder);
        self.keep("bookmarks", key, list)
    }

    pub fn add_recent(&mut self, key: &str, folder: &str) -> Result<()> {
        let mut list = self.kept("recent", key);
        if !is_kept_path(folder) || list.first().map(String::as_str) == Some(folder) {
            return Ok(());
        }
        list.retain(|p| p != folder);
        list.insert(0, folder.to_string());
        list.truncate(MAX_RECENT);
        self.keep("recent", key, list)
    }

    pub fn settings(&self) -> &Object {
        &self.settings
    }

    pub fn setting_str(&self, key: &str) -> &str {
        string(&self.settings, key)
    }

    pub fn set_settings(&mut self, patch: &Object) -> Result<Object> {
        let finite = |k: &str| patch.get(k).and_then(Value::as_f64);
        for (key, min, max) in [
            ("fontSize", 9.0, 28.0),
            ("sidebarWidth", 160.0, 480.0),
            ("panelWidth", 280.0, 900.0),
            ("termHeight", 0.0, 4000.0),
            ("concurrency", 1.0, 4.0),
            ("activityHeight", 100.0, 2000.0),
        ] {
            if let Some(n) = finite(key) {
                self.settings.insert(key.into(), js::num(js::round(n).clamp(min, max)));
            }
        }
        if let Some(n) = finite("localSplit") {
            self.settings.insert("localSplit".into(), js::num(n.clamp(0.25, 0.75)));
        }
        for k in [
            "panelOpen",
            "showHidden",
            "followTerminal",
            "localOpen",
            "localShowHidden",
            "sidebarCollapsed",
            "updateCheck",
            "updatePrereleases",
            "pinLocal",
            "keepDates",
            "notifyTransfers",
            "tabColors",
            "welcome",
            "altTabs",
        ] {
            if let Some(Value::Bool(b)) = patch.get(k) {
                self.settings.insert(k.into(), (*b).into());
            }
        }
        if let Some(n) = finite("lastUpdateCheck") {
            self.settings.insert("lastUpdateCheck".into(), js::num(n));
        }
        for k in ["lastDownloadDir", "lastLocalDir", "editorPath", "skippedVersion", "lastUpdateDir", "lastShell"] {
            if let Some(Value::String(s)) = patch.get(k) {
                self.settings.insert(k.into(), s.clone().into());
            }
        }
        if let Some(Value::String(s)) = patch.get("defaultShell") {
            if js::len(s) <= 120 {
                self.settings.insert("defaultShell".into(), s.clone().into());
            }
        }
        if let Some(Value::String(s)) = patch.get("editor") {
            if EDITOR_CHOICES.contains(&s.as_str()) {
                self.settings.insert("editor".into(), s.clone().into());
            }
        }
        if let Some(Value::String(s)) = patch.get("splitDirection") {
            if s == "row" || s == "col" {
                self.settings.insert("splitDirection".into(), s.clone().into());
            }
        }
        /* Key files on other computers that the user allowed, each by its exact path. */
        if let Some(Value::Array(list)) = patch.get("networkKeys") {
            let paths: Vec<Value> = list.iter().filter(|p| p.is_string()).cloned().collect();
            self.settings.insert("networkKeys".into(), paths[paths.len().saturating_sub(200)..].to_vec().into());
        }
        if let Some(Value::Object(columns)) = patch.get("columns") {
            let mut merged = self.settings.get("columns").and_then(Value::as_object).cloned().unwrap_or_default();
            merged.extend(columns.clone());
            self.settings.insert("columns".into(), clean_columns(Some(&merged.into())));
        }
        if let Some(dirs @ Value::Object(_)) = patch.get("localDirs") {
            self.settings.insert("localDirs".into(), dirs.clone());
        }
        self.write_settings()?;
        Ok(self.settings.clone())
    }

    pub fn network_keys(&self) -> Vec<String> {
        let list = self.settings.get("networkKeys").and_then(Value::as_array);
        list.into_iter().flatten().filter_map(|p| p.as_str().map(String::from)).collect()
    }
}
