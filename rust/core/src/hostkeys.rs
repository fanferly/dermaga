// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Server keys trusted on first use, in the file format of `src/core/hostkeys.js`.

use crate::files::{read_json, write_json, Notify};
use crate::{js, Result};
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq)]
pub struct HostKey {
    pub r#type: String,
    pub fingerprint: String,
}

pub struct HostKeys {
    file: PathBuf,
    data: Mutex<Map<String, Value>>,
}

pub fn id(host: &str, port: u16) -> String {
    format!("{}:{port}", host.to_lowercase())
}

/// Is this the content of a list of trusted keys?
pub fn valid(v: &Value) -> bool {
    v.as_object().is_some_and(|o| o.values().all(|e| e.get("fingerprint").is_some_and(Value::is_string)))
}

fn text(e: &Value, key: &str) -> String {
    e.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

impl HostKeys {
    pub fn open(file: PathBuf, notify: &Notify) -> Result<Self> {
        let data = match read_json(&file, valid, notify)? {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        Ok(Self { file, data: Mutex::new(data) })
    }

    fn save(&self, data: &Map<String, Value>) -> Result<()> {
        write_json(&self.file, &Value::Object(data.clone()))
    }

    pub fn get(&self, host: &str, port: u16) -> Option<HostKey> {
        self.data.lock().unwrap().get(&id(host, port)).map(|e| HostKey { r#type: text(e, "type"), fingerprint: text(e, "fingerprint") })
    }

    pub fn set(&self, host: &str, port: u16, key: &HostKey) -> Result<()> {
        let mut data = self.data.lock().unwrap();
        let entry = json!({ "type": key.r#type, "fingerprint": key.fingerprint, "addedAt": js::iso_time(std::time::SystemTime::now()) });
        data.insert(id(host, port), entry);
        self.save(&data)
    }

    pub fn remove(&self, host: &str, port: u16) -> Result<()> {
        let mut data = self.data.lock().unwrap();
        data.shift_remove(&id(host, port));
        self.save(&data)
    }

    /// `[{server, type, fingerprint}]`, sorted by server.
    pub fn list(&self) -> Value {
        let data = self.data.lock().unwrap();
        let mut entries: Vec<_> = data.iter().collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        entries
            .into_iter()
            .map(|(server, e)| json!({ "server": server, "type": text(e, "type"), "fingerprint": text(e, "fingerprint") }))
            .collect()
    }

    /// One entry of the list, and only while it still holds that fingerprint.
    pub fn remove_entry(&self, server: &str, print: &str) -> Result<bool> {
        let mut data = self.data.lock().unwrap();
        if data.get(server).map(|e| text(e, "fingerprint")).as_deref() != Some(print) {
            return Ok(false);
        }
        data.shift_remove(server);
        self.save(&data)?;
        Ok(true)
    }

    /// Adds entries of another list under their own names; one that is there is never replaced.
    /// Returns (added, the names that are there with another key).
    pub fn merge(&self, other: &Map<String, Value>) -> Result<(usize, Vec<String>)> {
        let mut data = self.data.lock().unwrap();
        let (mut added, mut differs) = (0, Vec::new());
        for (server, entry) in other {
            let print = text(entry, "fingerprint");
            let kind = text(entry, "type");
            if js::len(server) > 300 || js::len(&print) > 100 || js::len(&kind) > 100 || print.is_empty() || server == "__proto__" {
                continue;
            }
            match data.get(server) {
                Some(have) if text(have, "fingerprint") != print => differs.push(server.clone()),
                Some(_) => {}
                None => {
                    let at = text(entry, "addedAt");
                    data.insert(server.clone(), json!({ "type": kind, "fingerprint": print, "addedAt": js::head(&at, 40) }));
                    added += 1;
                }
            }
        }
        if added > 0 {
            self.save(&data)?;
        }
        Ok((added, differs))
    }
}
