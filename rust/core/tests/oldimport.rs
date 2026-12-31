// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Import from a made-up folder of the Electron version, which must stay as it was.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use dermaga_next_core::files::Notify;
use dermaga_next_core::hostkeys::{HostKey, HostKeys};
use dermaga_next_core::oldimport::Old;
use dermaga_next_core::secrets::{sealed, Cipher, Secrets};
use dermaga_next_core::store::Store;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use zeroize::Zeroizing;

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

/// Every file with its content and time of change.
fn snapshot(dir: &Path) -> BTreeMap<PathBuf, (String, std::time::SystemTime)> {
    let mut out = BTreeMap::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                stack.push(path);
            } else {
                let hash = format!("{:?}", Sha256::digest(std::fs::read(&path).unwrap()));
                let changed = std::fs::metadata(&path).unwrap().modified().unwrap();
                out.insert(path, (hash, changed));
            }
        }
    }
    out
}

const MASTER: [u8; 32] = [9; 32];

fn v10(text: &str) -> String {
    let nonce = [1u8; 12];
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&MASTER));
    let sealed = cipher.encrypt(Nonce::from_slice(&nonce), text.as_bytes()).unwrap();
    STANDARD.encode([b"v10".as_slice(), &nonce, &sealed].concat())
}

/// Stands for DPAPI: the key is "protected" by being reversed.
fn unprotect(data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    Some(Zeroizing::new(data.iter().rev().copied().collect()))
}

fn old_folder(dir: &Path) {
    let write = |name: &str, value: Value| std::fs::write(dir.join(name), value.to_string()).unwrap();
    let server = |id: &str, extra: Value| {
        let mut base = json!({ "id": id, "name": id, "host": format!("{id}.example.test"), "port": 22, "username": "sam", "auth": "password", "folderId": null });
        base.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        base
    };
    write(
        "servers.json",
        json!({ "version": 1,
            "folders": [ { "id": "g1", "name": "Work", "parentId": null, "color": "blue" }, { "id": "g2", "name": "Inner", "parentId": "g1" }, { "id": "g3", "name": "Empty", "parentId": null } ],
            "servers": [
                server("web", json!({ "folderId": "g2", "favorite": true, "legacyAlgorithms": true })),
                server("key", json!({ "auth": "key", "keyPath": "\\\\nas.example.test\\keys\\id", "startDir": "/srv" })),
                server("ask", json!({ "auth": "ask" })),
                server("broken", json!({})),
                server("here", json!({})),
                server("bad", json!({ "host": "" })),
                server("../x", json!({})),
            ] }),
    );
    write(
        "secrets.json",
        json!({ "web": { "password": v10("web-secret-é") }, "key": { "passphrase": v10("phrase-secret") }, "ask": { "password": v10("never") }, "broken": { "password": STANDARD.encode("v10 not sealed at all, too short?") } }),
    );
    write("Local State", json!({ "os_crypt": { "encrypted_key": STANDARD.encode([b"DPAPI".as_slice(), &MASTER].concat()) } }));
    write(
        "settings.json",
        json!({ "fontSize": 17, "sidebarWidth": 300, "editorPath": "C:\\tool.exe", "networkKeys": ["\\\\nas.example.test\\keys\\id"], "lastUpdateCheck": 5,
            "bookmarks": { "web": ["/var/www"], "bad": ["/x"], "@local": ["C:\\work"] }, "recent": { "web": ["/b", "/a"] } }),
    );
    write(
        "known_hosts.json",
        json!({ "web.example.test:22": { "type": "ssh-ed25519", "fingerprint": "SHA256:aaa", "addedAt": "2026-01-01T00:00:00.000Z" },
            "here.example.test:22": { "type": "ssh-ed25519", "fingerprint": "SHA256:old" } }),
    );
}

#[test]
fn brings_everything_over_and_leaves_the_old_folder_alone() {
    let root = std::env::temp_dir().join(format!("old-{}", dermaga_next_core::js::new_id()));
    let (old_dir, new_dir) = (root.join("old"), root.join("new"));
    std::fs::create_dir_all(&old_dir).unwrap();
    old_folder(&old_dir);
    let before = snapshot(&old_dir);

    let notify: Notify = Arc::new(|_| {});
    let mut store = Store::open(&new_dir, &notify).unwrap();
    let secrets = Secrets::open(new_dir.join("secrets.json"), Arc::new(Fixed), &notify).unwrap();
    let known = HostKeys::open(new_dir.join("known_hosts.json"), &notify).unwrap();
    known.set("here.example.test", 22, &HostKey { r#type: "ssh-ed25519".into(), fingerprint: "SHA256:mine".into() }).unwrap();

    let old = Old::read(&old_dir).unwrap();
    assert_eq!(old.skipped(), 2);
    let preview = old.preview(&store);
    assert_eq!(preview.len(), 5);
    assert_eq!(preview[0]["folderPath"], json!(["Work", "Inner"]));
    assert!(preview.iter().all(|p| p["duplicate"] == false && p.get("password").is_none()));
    let text = serde_json::to_string(&preview).unwrap();
    assert!(!text.contains("secret") && !text.contains("v10"), "a secret is in the preview");

    let all: Vec<usize> = (0..preview.len()).collect();
    let outcome = old.apply(&all, Some(unprotect), &mut store, &secrets, &known).unwrap();
    assert_eq!((outcome.servers, outcome.existing, outcome.passwords, outcome.unreadable), (5, 0, 2, 1));
    assert_eq!((outcome.host_keys, outcome.differing.as_slice()), (1, ["here.example.test:22".to_string()].as_slice()));
    assert_eq!(known.get("here.example.test", 22).unwrap().fingerprint, "SHA256:mine");
    assert_eq!(known.get("web.example.test", 22).unwrap().fingerprint, "SHA256:aaa");

    let data = store.list();
    assert_eq!(data["folders"].as_array().unwrap().len(), 3);
    assert_eq!(data["folders"][0], json!({ "id": "g1", "name": "Work", "parentId": null, "color": "blue" }));
    let web = store.server("web").unwrap();
    assert_eq!(
        (web["folderId"].as_str(), web["favorite"].as_bool(), web["legacyAlgorithms"].as_bool()),
        (Some("g2"), Some(true), Some(true))
    );
    assert_eq!(store.server("key").unwrap()["keyPath"], "\\\\nas.example.test\\keys\\id");
    assert_eq!(secrets.get("web", "password").unwrap().as_str(), "web-secret-é");
    assert_eq!(secrets.get("key", "passphrase").unwrap().as_str(), "phrase-secret");
    assert!(secrets.get("ask", "password").is_none());
    assert_eq!(store.places("web"), json!({ "bookmarks": ["/var/www"], "recent": ["/b", "/a"] }));
    assert_eq!(store.places("@local")["bookmarks"], json!(["C:\\work"]));
    assert_eq!(store.places("bad")["bookmarks"], json!([]));
    let settings = store.settings();
    assert_eq!((settings["fontSize"].as_i64(), settings["sidebarWidth"].as_i64()), (Some(17), Some(300)));
    assert_eq!((settings["editorPath"].as_str(), settings["networkKeys"].as_array().map(Vec::len)), (Some(""), Some(0)));

    /* A second time nothing is added or replaced. */
    let preview = old.preview(&store);
    assert!(preview.iter().all(|p| p["duplicate"] == true));
    let again = old.apply(&all, Some(unprotect), &mut store, &secrets, &known).unwrap();
    assert_eq!((again.servers, again.existing, again.passwords, again.host_keys), (0, 5, 0, 0));
    assert_eq!(store.list()["folders"].as_array().unwrap().len(), 3);

    /* Without the passwords, and on a system that cannot open them. */
    let other = root.join("other");
    let mut store = Store::open(&other, &notify).unwrap();
    let secrets = Secrets::open(other.join("secrets.json"), Arc::new(Fixed), &notify).unwrap();
    let outcome = old.apply(&[0], None, &mut store, &secrets, &known).unwrap();
    assert_eq!((outcome.servers, outcome.passwords, outcome.unreadable), (1, 0, 0));
    assert!(!other.join("secrets.json").exists());

    assert!(snapshot(&old_dir) == before, "the old folder was changed");
    std::fs::remove_dir_all(root).unwrap();
}

/// A profile made by Electron itself (`scripts/make-old-profile.js`), with real encryption.
#[cfg(windows)]
#[test]
fn reads_what_electron_encrypted() {
    let Some(dir) = std::env::var_os("DERMAGA_OLD_DIR").map(PathBuf::from) else {
        assert!(std::env::var_os("CI").is_none(), "DERMAGA_OLD_DIR is not set");
        return;
    };
    let before = snapshot(&dir);
    let new_dir = std::env::temp_dir().join(format!("old-{}", dermaga_next_core::js::new_id()));
    let notify: Notify = Arc::new(|_| {});
    let mut store = Store::open(&new_dir, &notify).unwrap();
    let secrets = Secrets::open(new_dir.join("secrets.json"), dermaga_next_core::secrets::system(), &notify).unwrap();
    let known = HostKeys::open(new_dir.join("known_hosts.json"), &notify).unwrap();
    let old = Old::read(&dir).unwrap();
    let all: Vec<usize> = (0..old.preview(&store).len()).collect();
    let unprotect = dermaga_next_core::oldimport::system_unprotect();
    let outcome = old.apply(&all, unprotect, &mut store, &secrets, &known).unwrap();
    assert_eq!((outcome.passwords, outcome.unreadable), (2, 0));
    assert_eq!(secrets.get("invented-web", "password").unwrap().as_str(), "invented-password-é-✓");
    assert_eq!(secrets.get("invented-key", "passphrase").unwrap().as_str(), "invented passphrase");
    assert!(snapshot(&dir) == before, "the old folder was changed");
    std::fs::remove_dir_all(new_dir).unwrap();
}
