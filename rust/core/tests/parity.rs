// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The Rust code against what the JavaScript modules do with the same input. The expected
//! values are written by `scripts/parity.js`.

use dermaga_next_core::files::Notify;
use dermaga_next_core::secrets::{sealed, Cipher, Secrets};
use dermaga_next_core::store::{Object, Store, Undo};
use dermaga_next_core::{exchange, importers, js, paths, store};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

fn fixtures() -> Value {
    serde_json::from_str(include_str!("fixtures/parity.json")).unwrap()
}

fn list(v: &Value) -> &Vec<Value> {
    v.as_array().unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    list(v).iter().map(|s| s.as_str().unwrap().to_string()).collect()
}

fn outcome(r: Result<Value, String>) -> Value {
    match r {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": e }),
    }
}

fn expected(v: &Value) -> Value {
    match v.get("err") {
        Some(e) => json!({ "err": e }),
        None => json!({ "ok": v["ok"] }),
    }
}

#[test]
fn servers_are_checked_alike() {
    for case in list(&fixtures()["servers"]) {
        let input = &case["input"];
        let got = outcome(store::clean_server(input).map(Value::from));
        assert_eq!(got, expected(case), "{input}");
    }
}

fn temp() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("parity-{}", js::new_id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

struct Run {
    store: Store,
    made: Vec<String>,
    known: Vec<String>,
    moves: Vec<Undo>,
}

impl Run {
    fn step(&mut self, op: &str, a: &[Value]) -> Result<Value, String> {
        let text = |i: usize| a[i].as_str().unwrap_or("").to_string();
        let store = &mut self.store;
        match op {
            "saveServer" => store.save_server(&a[0]).map(Value::from),
            "saveFolder" => store.save_folder(&a[0]).map(Value::from),
            "removeFolder" => store.remove_folder(&text(0)).map(|()| Value::Null),
            "removeServer" => store.remove_servers(&[text(0)]).map(|()| Value::Null),
            "removeServers" => store.remove_servers(&strings(&a[0])).map(|()| Value::Null),
            "setFavorite" => store.set_favorite(&text(0), a[1] == true).map(|()| Value::Null),
            "moveItems" => {
                let undo = store.move_items(&strings(&a[0]["servers"]), &strings(&a[0]["folders"]), a[1].as_str())?;
                let counts = undo.counts();
                self.moves.push(undo);
                Ok(json!([counts.0, counts.1]))
            }
            "undo" => store.undo_move(&self.moves[a[0].as_u64().unwrap() as usize - 1]).map(Value::from),
            "ensureFolder" => store.ensure_folder(&strings(&a[0]), a[1].as_object().unwrap()).map(|()| Value::Null),
            "importServers" => store.import_servers(list(&a[0]), a[1].as_object().unwrap()).map(|ids| ids.iter().flatten().count().into()),
            "places" => Ok(store.places(&text(0))),
            "addBookmark" => store.add_bookmark(&text(0), &text(1)).map(|()| Value::Null),
            "removeBookmark" => store.remove_bookmark(&text(0), &text(1)).map(|()| Value::Null),
            "addRecent" => store.add_recent(&text(0), &text(1)).map(|()| Value::Null),
            "setSettings" => store.set_settings(a[0].as_object().unwrap()).map(|_| Value::Null),
            "list" => Ok(store.list()),
            other => panic!("unknown step {other}"),
        }
    }

    fn collect(&mut self) {
        let all = self.store.list();
        for key in ["folders", "servers"] {
            for id in list(&all[key]).iter().filter_map(|x| x["id"].as_str()) {
                if !self.known.iter().any(|k| k == id) {
                    self.known.push(id.into());
                    self.made.push(id.into());
                }
            }
        }
    }

    fn fill(&self, v: &Value) -> Value {
        match v {
            Value::String(s) => match s.strip_prefix('$').and_then(|n| n.parse::<usize>().ok()) {
                Some(n) => self.made[n].clone().into(),
                None => v.clone(),
            },
            Value::Array(a) => a.iter().map(|x| self.fill(x)).collect(),
            Value::Object(o) => o.iter().map(|(k, x)| (k.clone(), self.fill(x))).collect::<Object>().into(),
            _ => v.clone(),
        }
    }

    fn normal(&self, text: &str) -> String {
        let text = self.made.iter().enumerate().fold(text.to_string(), |t, (i, id)| t.replace(id, &format!("${i}")));
        regex::Regex::new("broken-[0-9TZ-]+").unwrap().replace_all(&text, "broken-T").into_owned()
    }

    fn value(&self, v: &Value) -> Value {
        serde_json::from_str(&self.normal(&js::stringify(v))).unwrap()
    }
}

#[test]
fn the_store_behaves_alike() {
    for case in list(&fixtures()["stores"]) {
        let name = case["name"].as_str().unwrap();
        let dir = temp();
        for (file, text) in case["files"].as_object().unwrap() {
            std::fs::write(dir.join(file), text.as_str().unwrap()).unwrap();
        }
        let notices = Arc::new(Mutex::new(Vec::new()));
        let heard = notices.clone();
        let notify: Notify = Arc::new(move |m| heard.lock().unwrap().push(m));
        let store = Store::open(&dir, &notify).unwrap();
        let mut run = Run { store, made: Vec::new(), known: Vec::new(), moves: Vec::new() };
        run.collect();
        run.made.clear();
        for (i, step) in list(&case["steps"]).iter().enumerate() {
            let step = list(step);
            let args: Vec<Value> = step[1..].iter().map(|a| run.fill(a)).collect();
            let got = run.step(step[0].as_str().unwrap(), &args);
            run.collect();
            let got = run.value(&outcome(got));
            assert_eq!(got, expected(&case["results"][i]), "{name}, step {i}: {}", step[0]);
        }
        /* The files are the same to the byte, so that either program can read the other's. */
        let mut after = Object::new();
        let mut files: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().path()).collect();
        files.sort();
        for file in files {
            let file_name = run.normal(&file.file_name().unwrap().to_string_lossy());
            after.insert(file_name, run.normal(&std::fs::read_to_string(&file).unwrap()).into());
        }
        assert_eq!(Value::from(after), case["after"], "{name}");
        assert_eq!(run.value(&Value::from(run.store.settings().clone())), case["settings"], "{name}");
        let notices: Vec<String> = notices.lock().unwrap().iter().map(|n| run.normal(n)).collect();
        assert_eq!(notices, strings(&case["notices"]), "{name}");
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn connections_files_are_read_alike() {
    for case in list(&fixtures()["exchange"]) {
        let text = case["text"].as_str().unwrap();
        let got = exchange::parse_exchange(text).map(|p| {
            json!({ "items": p.items, "emptyFolders": p.empty_folders, "skipped": p.skipped, "colors": p.colors, "secrets": p.envelope.is_some() })
        });
        assert_eq!(outcome(got), expected(case), "{text}");
    }
}

struct Fixed;
impl Cipher for Fixed {
    fn available(&self) -> bool {
        true
    }
    fn encrypt(&self, aad: &str, plain: &[u8]) -> Result<Vec<u8>, String> {
        sealed::encrypt(&[3; 32], aad, plain)
    }
    fn decrypt(&self, aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        sealed::decrypt(&[3; 32], aad, data)
    }
}

fn without_time(text: &str) -> String {
    regex::Regex::new("\"exportedAt\": \"[^\"]+\"").unwrap().replace(text, "T").into_owned()
}

#[test]
fn connections_files_cross_over() {
    let fixtures = fixtures();
    let exports = &fixtures["exports"];
    let password = exports["password"].as_str().unwrap();
    let plain = exchange::build_export(&exports["data"], None, "").unwrap();
    assert_eq!(without_time(&plain), without_time(exports["plain"].as_str().unwrap()));

    /* Written by the Electron app, read here. */
    let parsed = exchange::parse_exchange(exports["sealed"].as_str().unwrap()).unwrap();
    let envelope = parsed.envelope.as_ref().unwrap();
    let secrets = exchange::decrypt_secrets(envelope, password).unwrap();
    assert_eq!(secrets["s1"]["password"].as_str(), exports["secrets"]["s1"]["password"].as_str().unwrap());
    assert_eq!(secrets["s2"]["passphrase"].as_str(), "phrase");
    assert!(exchange::decrypt_secrets(envelope, "not the password").unwrap_err().starts_with("Wrong file password"));
    let changed = exports["sealed"].as_str().unwrap().replace("build.example.test", "evil.example.test");
    let changed = exchange::parse_exchange(&changed).unwrap();
    assert!(exchange::decrypt_secrets(changed.envelope.as_ref().unwrap(), password).is_err(), "a changed host got the password");

    /* Imported with their passwords, and left out with a wrong file password. */
    let dir = temp();
    let notify: Notify = Arc::new(|_| {});
    let mut store = Store::open(&dir, &notify).unwrap();
    let saved = Secrets::open(dir.join("secrets.json"), Arc::new(Fixed), &notify).unwrap();
    assert!(exchange::apply_import(&parsed, &parsed.items, Some("wrong password!"), &mut store, &saved).is_err());
    assert_eq!(store.server_count(), 0);
    assert_eq!(exchange::apply_import(&parsed, &parsed.items, Some(password), &mut store, &saved).unwrap(), (3, 2));
    let data = store.list();
    let collected = exchange::collect_secrets(&data, &saved).unwrap();
    assert_eq!(collected.len(), 2);

    /* Written here, read by the Electron app. */
    let sealed = exchange::build_export(&exports["data"], exports["secrets"].as_object(), password).unwrap();
    assert!(!sealed.contains("phrase\""));
    let file = dir.join("export.json");
    std::fs::write(&file, &sealed).unwrap();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/../scripts/parity.js");
    match std::process::Command::new("node").args([script, "--read"]).arg(&file).arg(password).output() {
        Ok(out) if out.status.success() => {
            let read: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(read["secrets"], exports["secrets"]);
            assert_eq!(read["items"].as_array().unwrap().len(), 3);
        }
        other => {
            assert!(std::env::var_os("REQUIRE_NODE").is_none(), "{other:?}");
            eprintln!("SKIPPED: node did not run");
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn other_programs_are_read_alike() {
    let f = fixtures();
    let reg = importers::parse_reg_query(f["reg"]["text"].as_str().unwrap());
    assert_eq!(Value::from(reg.items), f["reg"]["items"]);
    assert_eq!(f["reg"]["skipped"], reg.skipped);
    for case in list(&f["mtputty"]) {
        let text = case["text"].as_str().unwrap();
        let got = importers::parse_mtputty(text, &reg.by_name);
        assert_eq!(Value::from(got.items), case["items"], "{text}");
        assert_eq!((case["skipped"].as_u64(), case["nodes"].as_u64()), (Some(got.skipped as u64), Some(got.nodes as u64)), "{text}");
    }
    for case in list(&f["decode"]) {
        use base64::Engine;
        let data = base64::engine::general_purpose::STANDARD.decode(case["bytes"].as_str().unwrap()).unwrap();
        /* Node keeps a byte order mark that follows the one it strips. */
        assert_eq!(importers::decode_text(&data), case["text"].as_str().unwrap(), "{data:?}");
    }
    let d = &f["duplicates"];
    assert_eq!(Value::from(importers::mark_duplicates(list(&d["incoming"]), list(&d["existing"]))), d["out"]);
    for case in list(&f["network"]) {
        let path = case["path"].as_str().unwrap();
        assert_eq!(case["win32"], paths::is_network_path(path, true), "{path}");
        assert_eq!(case["linux"], paths::is_network_path(path, false), "{path}");
    }
    for case in list(&f["restrict"]) {
        let got = importers::restrict_import(&case["item"], case["allow"] == true, case["platform"] == "win32");
        assert_eq!(got, case["out"], "{case}");
    }
}

#[test]
fn the_folder_query_is_the_same_command() {
    assert_eq!(dermaga_next_core::cwd::command(), fixtures()["cwdCommand"].as_str().unwrap());
}

#[test]
fn names_paths_and_limits_are_alike() {
    use dermaga_next_core::{alerts, edit, editors, localfs, remoteops};
    let files = &fixtures()["files"];
    let text = |v: &Value| v.as_str().unwrap().to_string();
    let both = |work: &dyn Fn(bool) -> Result<Value, String>| json!([outcome(work(true)), outcome(work(false))]);
    let wanted = |v: &Value| Value::from(list(v).iter().map(expected).collect::<Vec<_>>());
    for case in list(&files["names"]) {
        let name = case["name"].as_str().unwrap();
        assert_eq!(paths::safe_local_name(name), text(&case["safe"]), "safe {name:?}");
        assert_eq!(edit::local_name(&format!("/srv/{name}")), text(&case["local"]), "local {name:?}");
        assert_eq!(paths::is_entry_name(name), case["entry"] == true, "entry {name:?}");
        let copies: Vec<String> = [(false, 1), (false, 2), (true, 1)].map(|(dir, n)| remoteops::copy_name(name, dir, n)).into();
        assert_eq!(json!(copies), case["copies"], "copies of {name:?}");
        assert_eq!(outcome(paths::join_remote("/srv", name).map(Value::from)), expected(&case["join"]), "join {name:?}");
        assert_eq!(both(&|w| localfs::clean_name(name, w).map(Value::from)), wanted(&case["clean"]), "new name {name:?}");
        assert_eq!(both(&|w| localfs::entry_name(name, w).map(Value::from)), wanted(&case["listed"]), "listed name {name:?}");
        let hidden = [true, false].map(|w| [localfs::is_hidden_name(name, w, false), localfs::is_hidden_name(name, w, true)]);
        assert_eq!(json!(hidden), case["hidden"], "hidden {name:?}");
    }
    for case in list(&files["paths"]) {
        let input = case["input"].as_str().unwrap();
        assert_eq!(both(&|w| localfs::clean_path(input, w).map(Value::from)), wanted(&case["clean"]), "path {input:?}");
    }
    for case in list(&files["destinations"]) {
        let input = case["input"].as_str().unwrap();
        assert_eq!(outcome(remoteops::destination(input).map(Value::from)), expected(case), "destination {input:?}");
    }
    for case in list(&files["binary"]) {
        let head: Vec<u8> = list(&case["head"]).iter().map(|b| b.as_u64().unwrap() as u8).collect();
        assert_eq!(edit::looks_binary(&head), case["binary"] == true, "{head:?}");
    }
    for case in list(&files["registry"]) {
        assert_eq!(json!(editors::parse_reg_value(case["text"].as_str().unwrap())), case["value"], "{case}");
    }
    for case in list(&files["notices"]) {
        let (title, body) = alerts::text(&strings(&case["done"]), &strings(&case["failed"]), "My <server> & co", case["markup"] == true);
        assert_eq!((title, body), (text(&case["title"]), text(&case["body"])), "{case}");
    }
}
