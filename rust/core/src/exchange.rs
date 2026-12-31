// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The connections file of `src/core/exchange.js`: folders and server settings, optionally
//! with the saved passwords encrypted under a password of the file (scrypt, AES-256-GCM).
//! The part that is not encrypted is authenticated by the same tag.

use crate::secrets::{Secrets, KINDS};
use crate::store::{clean_color, clean_server, Object, Store};
use crate::{js, Result};
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use zeroize::Zeroizing;

const FORMAT: &str = "dermaga-connections";
const MIN_PASSWORD: usize = 10;
pub const MAX_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ENTRIES: usize = 5000;
const MAX_SECRET: usize = 4096;
const SERVER_FIELDS: [&str; 14] = [
    "id",
    "kind",
    "distro",
    "name",
    "folderId",
    "host",
    "port",
    "username",
    "auth",
    "keyPath",
    "startDir",
    "startInTerminal",
    "legacyAlgorithms",
    "note",
];
const WRONG: &str = "Wrong file password, or the file has been changed.";
const BROKEN: &str = "This is not a valid Dermaga connections file.";

pub struct Envelope {
    n: u64,
    r: u64,
    p: u64,
    salt: Vec<u8>,
    iv: Vec<u8>,
    tag: Vec<u8>,
    data: Vec<u8>,
    aad: String,
}

pub struct Parsed {
    /// `{ref, folderPath, ...server fields}`
    pub items: Vec<Value>,
    pub empty_folders: Vec<Vec<String>>,
    pub skipped: usize,
    /// By the JSON of a group's path.
    pub colors: Object,
    pub envelope: Option<Envelope>,
}

fn file_key(password: &str, salt: &[u8], n: u64, r: u64, p: u64) -> Result<Zeroizing<[u8; 32]>> {
    let params = scrypt::Params::new(n.trailing_zeros() as u8, r as u32, p as u32, 32).map_err(|_| BROKEN)?;
    let mut key = Zeroizing::new([0u8; 32]);
    scrypt::scrypt(password.as_bytes(), salt, &params, key.as_mut()).map_err(|_| BROKEN)?;
    Ok(key)
}

fn check_password(password: &str) -> Result<()> {
    if !(MIN_PASSWORD..=1024).contains(&js::len(password)) {
        return Err(format!("The file password must have at least {MIN_PASSWORD} characters."));
    }
    Ok(())
}

/// `secrets` maps a server id to `{password?, passphrase?}`; `None` for a file without.
pub fn build_export(data: &Value, secrets: Option<&Object>, password: &str) -> Result<String> {
    if secrets.is_some() {
        check_password(password)?;
    }
    let pick =
        |o: &Value, keys: &[&str]| -> Object { keys.iter().filter_map(|k| o.get(*k).map(|v| ((*k).to_string(), v.clone()))).collect() };
    let list = |key: &str| data.get(key).and_then(Value::as_array).into_iter().flatten();
    let folders: Vec<Value> = list("folders")
        .map(|f| {
            let mut out = pick(f, &["id", "name", "parentId"]);
            if !clean_color(f.get("color")).is_empty() {
                out.insert("color".into(), f["color"].clone());
            }
            out.into()
        })
        .collect();
    let servers: Vec<Value> = list("servers").map(|s| pick(s, &SERVER_FIELDS).into()).collect();
    let mut file = json!({
        "format": FORMAT,
        "version": 1,
        "exportedAt": js::iso_time(std::time::SystemTime::now()),
        "folders": folders,
        "servers": servers,
    });
    if let Some(secrets) = secrets {
        let (n, r, p) = (1u64 << 17, 8, 1);
        let salt = js::random::<16>();
        let iv = js::random::<12>();
        let key = file_key(password, &salt, n, r, p)?;
        let aad = js::stringify(&file);
        let plain = Zeroizing::new(js::stringify(&Value::Object(secrets.clone())));
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key.as_ref()));
        let sealed = cipher
            .encrypt(Nonce::from_slice(&iv), Payload { msg: plain.as_bytes(), aad: aad.as_bytes() })
            .map_err(|_| "Encryption failed")?;
        let (body, tag) = sealed.split_at(sealed.len() - 16);
        file["secrets"] = json!({
            "kdf": "scrypt", "N": n, "r": r, "p": p,
            "salt": STANDARD.encode(salt), "iv": STANDARD.encode(iv), "tag": STANDARD.encode(tag), "data": STANDARD.encode(body),
        });
    }
    Ok(js::pretty(&file))
}

/// Base64 as Node reads it: other characters are passed over, padding ends it.
fn lenient_base64(text: &str) -> Vec<u8> {
    let mut clean: String = text
        .chars()
        .take_while(|c| *c != '=')
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    /* The bits left over in the last character are not data. */
    let config = base64::engine::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true);
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        config.with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
    );
    engine.decode(&clean).or_else(|_| STANDARD_NO_PAD.decode(&clean)).unwrap_or_default()
}

fn read_envelope(s: &Value, aad: String) -> Result<Envelope> {
    if !s.is_object() || s.get("kdf").and_then(Value::as_str) != Some("scrypt") {
        return Err(BROKEN.into());
    }
    let within = |key: &str, min: u64, max: u64| {
        let n = s.get(key).and_then(Value::as_f64)?;
        (n.fract() == 0.0 && n >= min as f64 && n <= max as f64).then_some(n as u64)
    };
    let kdf = (within("N", 1 << 14, 1 << 20), within("r", 1, 16), within("p", 1, 4));
    let (Some(n), Some(r), Some(p)) = kdf else { return Err("The file uses encryption settings that are not accepted.".into()) };
    if !n.is_power_of_two() || 128 * n * r > 256 * 1024 * 1024 {
        return Err("The file uses encryption settings that are not accepted.".into());
    }
    let bytes = |key: &str, length: Option<usize>| -> Result<Vec<u8>> {
        let out = lenient_base64(s.get(key).and_then(Value::as_str).ok_or(BROKEN)?);
        match length {
            Some(l) if out.len() != l => Err(BROKEN.into()),
            _ => Ok(out),
        }
    };
    Ok(Envelope {
        n,
        r,
        p,
        salt: bytes("salt", Some(16))?,
        iv: bytes("iv", Some(12))?,
        tag: bytes("tag", Some(16))?,
        data: bytes("data", None)?,
        aad,
    })
}

/// Checks the whole file and every field, without deriving any key.
pub fn parse_exchange(text: &str) -> Result<Parsed> {
    if text.len() as u64 > MAX_BYTES {
        return Err("The file is too large to be a connections file.".into());
    }
    let mut file: Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text)).map_err(|_| BROKEN)?;
    if !file.is_object() || file.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Err(BROKEN.into());
    }
    if file.get("version").and_then(Value::as_f64) != Some(1.0) {
        return Err("This connections file was made by a different version and cannot be read.".into());
    }
    let secrets = file.as_object_mut().and_then(|o| o.shift_remove("secrets"));
    let list = |key: &str| file.get(key).and_then(Value::as_array).filter(|a| a.len() <= MAX_ENTRIES && a.iter().all(Value::is_object));
    let (Some(folder_list), Some(server_list)) = (list("folders"), list("servers")) else { return Err(BROKEN.into()) };

    let mut order: Vec<&str> = Vec::new();
    let mut folders: HashMap<&str, &Value> = HashMap::new();
    for f in folder_list {
        let (Some(id), Some(name)) = (f.get("id").and_then(Value::as_str), f.get("name").and_then(Value::as_str)) else {
            return Err(BROKEN.into());
        };
        if js::trim(name).is_empty() {
            return Err(BROKEN.into());
        }
        if folders.insert(id, f).is_none() {
            order.push(id);
        }
    }
    let parent = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).and_then(|p| folders.get(p).copied());
    let path_of = |start: Option<&Value>| {
        let mut names: Vec<String> = Vec::new();
        let mut seen = HashSet::new();
        let mut at = start;
        while let Some(f) = at {
            let id = f["id"].as_str().unwrap_or("");
            if !seen.insert(id) || names.len() >= 32 {
                break;
            }
            names.insert(0, js::head(js::trim(f["name"].as_str().unwrap_or("")), 100).to_string());
            at = parent(f, "parentId");
        }
        names
    };
    let mut colors = Object::new();
    for id in &order {
        let color = clean_color(folders[id].get("color"));
        if !color.is_empty() {
            colors.insert(js::stringify(&path_of(Some(folders[id])).into()), color.into());
        }
    }

    let mut items = Vec::new();
    let mut used = HashSet::new();
    let mut skipped = 0;
    for s in server_list {
        let Ok(mut clean) = clean_server(s) else {
            skipped += 1;
            continue;
        };
        let mut at = parent(s, "folderId");
        while let Some(f) = at {
            if !used.insert(f["id"].as_str().unwrap_or("")) {
                break;
            }
            at = parent(f, "parentId");
        }
        clean.shift_remove("folderId");
        let mut item = Object::new();
        item.insert("ref".into(), s.get("id").and_then(Value::as_str).unwrap_or("").into());
        item.insert("folderPath".into(), path_of(parent(s, "folderId")).into());
        item.extend(clean);
        items.push(item.into());
    }
    let empty_folders = order.iter().filter(|id| !used.contains(**id)).map(|id| path_of(Some(folders[id]))).collect();
    let envelope = match &secrets {
        None => None,
        Some(s) => Some(read_envelope(s, js::stringify(&file))?),
    };
    Ok(Parsed { items, empty_folders, skipped, colors, envelope })
}

/// Maps the `ref` of an item to its secrets.
pub fn decrypt_secrets(envelope: &Envelope, password: &str) -> Result<HashMap<String, HashMap<&'static str, Zeroizing<String>>>> {
    if js::len(password) > 1024 {
        return Err(WRONG.into());
    }
    let key = file_key(password, &envelope.salt, envelope.n, envelope.r, envelope.p)?;
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key.as_ref()));
    let sealed = [envelope.data.as_slice(), &envelope.tag].concat();
    let payload = Payload { msg: &sealed, aad: envelope.aad.as_bytes() };
    let plain = Zeroizing::new(cipher.decrypt(Nonce::from_slice(&envelope.iv), payload).map_err(|_| WRONG)?);
    let value: Value = serde_json::from_slice(&plain).map_err(|_| WRONG)?;
    let mut out = HashMap::new();
    for (reference, value) in value.as_object().ok_or(BROKEN)? {
        let value = value.as_object().ok_or(BROKEN)?;
        let mut entry = HashMap::new();
        for kind in KINDS {
            let Some(secret) = value.get(kind) else { continue };
            let secret = secret.as_str().filter(|s| js::len(s) <= MAX_SECRET && !s.contains('\0')).ok_or(BROKEN)?;
            entry.insert(kind, Zeroizing::new(secret.to_string()));
        }
        out.insert(reference.clone(), entry);
    }
    Ok(out)
}

/// The chosen servers only, with the groups they are in.
pub fn select_servers(data: &Value, ids: &[String]) -> Value {
    let list = |key: &str| data.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
    let (folders, servers) = (list("folders"), list("servers"));
    let chosen: Vec<Value> = servers.into_iter().filter(|s| s["id"].as_str().is_some_and(|id| ids.iter().any(|w| w == id))).collect();
    let by_id: HashMap<&str, &Value> = folders.iter().filter_map(|f| Some((f["id"].as_str()?, f))).collect();
    let mut keep = HashSet::new();
    for s in &chosen {
        let mut at = s["folderId"].as_str().and_then(|id| by_id.get(id));
        while let Some(f) = at {
            if !keep.insert(f["id"].as_str().unwrap_or("").to_string()) {
                break;
            }
            at = f["parentId"].as_str().and_then(|id| by_id.get(id));
        }
    }
    let folders: Vec<Value> = folders.iter().filter(|f| f["id"].as_str().is_some_and(|id| keep.contains(id))).cloned().collect();
    json!({ "folders": folders, "servers": chosen })
}

/// The only secret a server can use is the one matching its authentication type.
pub fn secret_kind(server: &Value) -> Option<&'static str> {
    match server.get("auth").and_then(Value::as_str) {
        Some("password") => Some("password"),
        Some("key") => Some("passphrase"),
        _ => None,
    }
}

/// What an export may carry. It never goes to the window.
pub fn collect_secrets(data: &Value, secrets: &Secrets) -> Result<Object> {
    if !secrets.available() {
        return Err("Secure storage is not available, so saved passwords cannot be exported.".into());
    }
    let mut out = Object::new();
    for s in data.get("servers").and_then(Value::as_array).into_iter().flatten() {
        let (Some(id), Some(kind)) = (s["id"].as_str(), secret_kind(s)) else { continue };
        if let Some(value) = secrets.get(id, kind).filter(|v| !v.is_empty()) {
            out.insert(id.into(), json!({ kind: value.as_str() }));
        }
    }
    Ok(out)
}

/// Adds the chosen items as new servers; nothing that exists is changed. With a file
/// password everything is decrypted before the first write, so a wrong one saves nothing.
/// Returns (servers, passwords).
pub fn apply_import(
    parsed: &Parsed,
    items: &[Value],
    password: Option<&str>,
    store: &mut Store,
    secrets: &Secrets,
) -> Result<(usize, usize)> {
    let passwords = match (password, &parsed.envelope) {
        (Some(password), Some(envelope)) if secrets.available() => decrypt_secrets(envelope, password)?,
        _ => HashMap::new(),
    };
    let added = store.import_servers(items, &parsed.colors)?;
    let mut saved = 0;
    for (item, id) in items.iter().zip(&added) {
        let (Some(id), Some(kind)) = (id, secret_kind(item)) else { continue };
        let value = passwords.get(item["ref"].as_str().unwrap_or("")).and_then(|e| e.get(kind)).filter(|v| !v.is_empty());
        if let Some(value) = value {
            saved += usize::from(secrets.set(id, kind, value)?);
        }
    }
    for path in &parsed.empty_folders {
        store.ensure_folder(path, &parsed.colors)?;
    }
    Ok((added.iter().flatten().count(), saved))
}
