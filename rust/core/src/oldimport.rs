// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Bringing over what the Electron version of Dermaga saved. Its folder is only ever read:
//! nothing in it is written, locked, removed or renamed. What it holds is checked like any
//! other input.

use crate::hostkeys::{self, HostKeys};
use crate::secrets::Secrets;
use crate::store::{clean_color, clean_server, Object, Store};
use crate::{importers, js, Result};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const MAX_DATA: u64 = 10 * 1024 * 1024;
const MAX_SMALL: u64 = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 5000;
/// Settings that are about the look of the window.
const APPEARANCE: [&str; 17] = [
    "fontSize",
    "sidebarWidth",
    "panelWidth",
    "panelOpen",
    "showHidden",
    "followTerminal",
    "localSplit",
    "termHeight",
    "sidebarCollapsed",
    "columns",
    "splitDirection",
    "tabColors",
    "activityHeight",
    "pinLocal",
    "keepDates",
    "concurrency",
    "defaultShell",
];

/// Opens what the system protected for Electron (DPAPI on Windows).
pub type Unprotect = fn(&[u8]) -> Option<Zeroizing<Vec<u8>>>;

#[cfg(windows)]
pub fn system_unprotect() -> Option<Unprotect> {
    Some(crate::secrets::platform::unprotect_plain)
}

/// Passwords are not brought over on this system yet.
#[cfg(not(windows))]
pub fn system_unprotect() -> Option<Unprotect> {
    None
}

fn read(file: &Path, max: u64) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(file).ok().filter(|m| m.is_file() && m.len() <= max)?;
    let mut data = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(file).ok()?.take(max).read_to_end(&mut data).ok()?;
    Some(data)
}

fn read_value(file: &Path, max: u64) -> Option<Value> {
    let data = read(file, max)?;
    let text = String::from_utf8_lossy(&data);
    serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).ok()
}

fn plain_id(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| {
        !s.is_empty() && s.len() <= 64 && *s != "__proto__" && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

struct Group {
    name: String,
    parent: Option<String>,
    color: &'static str,
}

pub struct Old {
    dir: PathBuf,
    groups: HashMap<String, Group>,
    order: Vec<String>,
    /// Checked servers with their old ids.
    servers: Vec<(String, Object, Option<String>)>,
    skipped: usize,
}

#[derive(Default, Debug, PartialEq)]
pub struct Outcome {
    pub servers: usize,
    /// Left out because a connection with that id is here already.
    pub existing: usize,
    pub passwords: usize,
    /// Saved passwords that could not be read or stored.
    pub unreadable: usize,
    pub host_keys: usize,
    /// Servers whose trusted key here differs from the old one; the one here stays.
    pub differing: Vec<String>,
}

/// Is there anything to bring over?
pub fn present(dir: &Path) -> bool {
    dir.join("servers.json").is_file()
}

impl Old {
    pub fn read(dir: &Path) -> Result<Old> {
        let data = read_value(&dir.join("servers.json"), MAX_DATA).ok_or("The list of Dermaga could not be read.")?;
        let list = |key: &str| data.get(key).and_then(Value::as_array).into_iter().flatten().take(MAX_ENTRIES);
        let mut groups = HashMap::new();
        let mut order = Vec::new();
        for f in list("folders") {
            let (Some(id), Some(name)) = (plain_id(&f["id"]), f["name"].as_str()) else { continue };
            let name = js::head(js::trim(name), 100);
            if name.is_empty() {
                continue;
            }
            let group = Group { name: name.into(), parent: plain_id(&f["parentId"]).map(String::from), color: clean_color(f.get("color")) };
            if groups.insert(id.to_string(), group).is_none() {
                order.push(id.to_string());
            }
        }
        let mut servers = Vec::new();
        let mut seen = HashSet::new();
        let mut skipped = 0;
        for s in list("servers") {
            let Some(id) = plain_id(&s["id"]).filter(|id| seen.insert(id.to_string())) else {
                skipped += 1;
                continue;
            };
            let Ok(mut clean) = clean_server(s) else {
                skipped += 1;
                continue;
            };
            if s["favorite"] == true {
                clean.insert("favorite".into(), true.into());
            }
            let folder = plain_id(&s["folderId"]).filter(|f| groups.contains_key(*f)).map(String::from);
            servers.push((id.to_string(), clean, folder));
        }
        Ok(Old { dir: dir.into(), groups, order, servers, skipped })
    }

    pub fn skipped(&self) -> usize {
        self.skipped
    }

    /// The names of the groups from the top to `id`.
    fn path(&self, id: Option<&str>) -> Vec<String> {
        self.chain(id).iter().map(|id| self.groups[*id].name.clone()).collect()
    }

    /// The group ids from the top to `id`; a loop ends the chain.
    fn chain<'a>(&'a self, id: Option<&'a str>) -> Vec<&'a str> {
        let mut out: Vec<&str> = Vec::new();
        let mut at = id;
        while let Some(id) = at.filter(|id| !out.contains(id) && out.len() < 32) {
            let Some(group) = self.groups.get(id) else { break };
            out.push(id);
            at = group.parent.as_deref();
        }
        out.reverse();
        out
    }

    /// Items for the preview of the import dialog, in the order of `apply`'s indexes.
    pub fn preview(&self, store: &Store) -> Vec<Value> {
        let items: Vec<Value> = self
            .servers
            .iter()
            .map(|(_, server, folder)| {
                let mut item = server.clone();
                item.remove("folderId");
                item.remove("favorite");
                item.insert("folderPath".into(), self.path(folder.as_deref()).into());
                item.into()
            })
            .collect();
        let existing = store.list()["servers"].as_array().cloned().unwrap_or_default();
        let mut marked = importers::mark_duplicates(&items, &existing);
        for (item, (id, ..)) in marked.iter_mut().zip(&self.servers) {
            if store.server(id).is_some() {
                item["duplicate"] = true.into();
            }
        }
        marked
    }

    fn key(&self, unprotect: Unprotect) -> Option<Zeroizing<Vec<u8>>> {
        let state = read_value(&self.dir.join("Local State"), MAX_SMALL)?;
        let data = STANDARD.decode(state["os_crypt"]["encrypted_key"].as_str()?).ok()?;
        unprotect(data.strip_prefix(b"DPAPI")?).filter(|k| k.len() == 32)
    }

    /// Format "v10": AES-256-GCM, the nonce before the sealed text.
    fn open(key: &[u8], stored: &str) -> Option<Zeroizing<String>> {
        let data = STANDARD.decode(stored).ok()?;
        let (nonce, sealed) = data.strip_prefix(b"v10")?.split_at_checked(12)?;
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
        let plain = Zeroizing::new(cipher.decrypt(Nonce::from_slice(nonce), sealed).ok()?);
        let text = std::str::from_utf8(&plain).ok().filter(|t| !t.is_empty() && t.len() <= 4096 && !t.contains('\0'))?;
        Some(Zeroizing::new(text.to_string()))
    }

    /// The group here that stands for an old one, made when there is none.
    fn group(&self, id: &str, store: &mut Store, made: &mut HashMap<String, String>) -> Option<String> {
        let mut parent: Option<String> = None;
        for old in self.chain(Some(id)) {
            let here = match made.get(old) {
                Some(here) => here.clone(),
                None => {
                    let group = &self.groups[old];
                    let same = |f: &&Object| {
                        f.get("name").and_then(Value::as_str) == Some(&group.name)
                            && f.get("parentId").and_then(Value::as_str) == parent.as_deref()
                    };
                    let found = store.folders().find(same).and_then(|f| f.get("id")).and_then(Value::as_str).map(String::from);
                    let here = if store.folder(old).is_some() {
                        old.to_string()
                    } else if let Some(found) = found {
                        found
                    } else {
                        let Value::Object(mut folder) = json!({ "id": old, "name": group.name, "parentId": parent }) else { return parent };
                        if !group.color.is_empty() {
                            folder.insert("color".into(), group.color.into());
                        }
                        store.insert("folders", folder);
                        old.to_string()
                    };
                    made.insert(old.to_string(), here.clone());
                    here
                }
            };
            parent = Some(here);
        }
        parent
    }

    /// Adds the chosen connections under their old ids, with their groups, bookmarks,
    /// trusted keys and, when asked for and possible, their passwords.
    pub fn apply(
        &self,
        indexes: &[usize],
        passwords: Option<Unprotect>,
        store: &mut Store,
        secrets: &Secrets,
        known: &HostKeys,
    ) -> Result<Outcome> {
        let mut out = Outcome::default();
        let first = store.server_count() == 0;
        let settings = read_value(&self.dir.join("settings.json"), MAX_SMALL).unwrap_or_default();
        let saved = read_value(&self.dir.join("secrets.json"), MAX_SMALL).unwrap_or_default();
        let key = passwords.and_then(|unprotect| self.key(unprotect));
        let mut made = HashMap::new();
        let mut added = Vec::new();
        let chosen: HashSet<usize> = indexes.iter().copied().collect();
        for (index, (id, server, folder)) in self.servers.iter().enumerate() {
            if !chosen.contains(&index) {
                continue;
            }
            if store.server(id).is_some() {
                out.existing += 1;
                continue;
            }
            let folder = folder.as_deref().and_then(|f| self.group(f, store, &mut made));
            let mut entry = Object::new();
            entry.insert("id".into(), id.clone().into());
            entry.extend(server.clone());
            if entry.contains_key("folderId") {
                entry.insert("folderId".into(), folder.map_or(Value::Null, Value::from));
            }
            store.insert("servers", entry);
            added.push((id.clone(), server));
        }
        /* Groups without a single server come along too. */
        let used: HashSet<&str> = self.servers.iter().flat_map(|(_, _, f)| self.chain(f.as_deref())).collect();
        for id in &self.order {
            if !used.contains(id.as_str()) {
                self.group(id, store, &mut made);
            }
        }
        out.servers = added.len();

        let places = |map: &str, key: &str| settings[map][key].as_array().cloned().unwrap_or_default();
        let keys = added.iter().map(|(id, _)| id.as_str()).chain(["@local"]);
        for name in keys {
            for folder in places("bookmarks", name).iter().filter_map(Value::as_str).take(crate::store::MAX_BOOKMARKS) {
                /* No room left is no reason to stop. */
                let _ = store.add_bookmark(name, folder);
            }
            for folder in
                places("recent", name).iter().filter_map(Value::as_str).take(crate::store::MAX_RECENT).collect::<Vec<_>>().iter().rev()
            {
                store.add_recent(name, folder)?;
            }
        }
        /* The look is only taken over by a program that has not been set up yet. */
        if first {
            let patch: Object = APPEARANCE.iter().filter_map(|k| settings.get(*k).map(|v| ((*k).to_string(), v.clone()))).collect();
            store.set_settings(&patch)?;
        }
        store.commit()?;

        for (id, server) in &added {
            let auth = server.get("auth").and_then(Value::as_str);
            let kind = match auth {
                Some("password") => "password",
                Some("key") => "passphrase",
                _ => continue,
            };
            let Some(stored) = saved[id.as_str()][kind].as_str().filter(|_| passwords.is_some()) else { continue };
            let value = key.as_ref().and_then(|key| Self::open(key, stored));
            match value {
                Some(value) if secrets.set(id, kind, &value)? => out.passwords += 1,
                _ => out.unreadable += 1,
            }
        }

        if let Some(Value::Object(trusted)) = read_value(&self.dir.join("known_hosts.json"), MAX_SMALL).filter(hostkeys::valid) {
            let trusted: Object = trusted.into_iter().take(MAX_ENTRIES).collect();
            (out.host_keys, out.differing) = known.merge(&trusted)?;
        }
        Ok(out)
    }
}
