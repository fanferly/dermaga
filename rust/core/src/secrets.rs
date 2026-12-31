// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Saved passwords and passphrases, encrypted by the operating system: `secrets.json`
//! version 2. Without encryption nothing is stored; there is no plain text fallback.

use crate::files::{read_json, write_json, Notify};
use crate::Result;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

pub const KINDS: [&str; 2] = ["password", "passphrase"];

/// `aad` names the server and the kind of the secret.
pub trait Cipher: Send + Sync {
    fn available(&self) -> bool;
    fn encrypt(&self, aad: &str, plain: &[u8]) -> Result<Vec<u8>>;
    fn decrypt(&self, aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>>;
}

fn aad(id: &str, kind: &str) -> String {
    /* A length keeps "a" + "b/c" and "a/b" + "c" apart. */
    format!("{}:{id}/{kind}", id.len())
}

pub struct Secrets {
    file: PathBuf,
    items: Mutex<Map<String, Value>>,
    cipher: Arc<dyn Cipher>,
}

fn valid(v: &Value) -> bool {
    v.get("version").and_then(Value::as_u64) == Some(2)
        && v.get("items").and_then(Value::as_object).is_some_and(|i| i.values().all(Value::is_object))
}

impl Secrets {
    pub fn open(file: PathBuf, cipher: Arc<dyn Cipher>, notify: &Notify) -> Result<Self> {
        let items = read_json(&file, valid, notify)?.and_then(|mut v| v.get_mut("items").map(Value::take));
        let items = match items {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        Ok(Self { file, items: Mutex::new(items), cipher })
    }

    fn save(&self, items: &Map<String, Value>) -> Result<()> {
        write_json(&self.file, &json!({ "version": 2, "items": items }))
    }

    pub fn available(&self) -> bool {
        self.cipher.available()
    }

    fn stored(&self, id: &str, kind: &str) -> Option<String> {
        self.items.lock().unwrap().get(id)?.get(kind)?.as_str().map(String::from)
    }

    /// `(hasPassword, hasPassphrase)`. Encryption is only asked about when something is
    /// stored: the first question to the system can be slow.
    pub fn has(&self, id: &str) -> (bool, bool) {
        let has = |kind| self.stored(id, kind).is_some() && self.available();
        (has("password"), has("passphrase"))
    }

    /// Never goes to the window.
    pub fn get(&self, id: &str, kind: &str) -> Option<Zeroizing<String>> {
        let data = STANDARD.decode(self.stored(id, kind)?).ok()?;
        if !self.available() {
            return None;
        }
        let plain = self.cipher.decrypt(&aad(id, kind), &data)?;
        std::str::from_utf8(&plain).ok().map(|s| Zeroizing::new(s.to_string()))
    }

    /// Returns false when nothing could be stored.
    pub fn set(&self, id: &str, kind: &str, value: &str) -> Result<bool> {
        if !KINDS.contains(&kind) {
            return Err("Unknown secret type".into());
        }
        if value.is_empty() {
            return self.remove(id, Some(kind));
        }
        if !self.available() {
            return Ok(false);
        }
        let data = STANDARD.encode(self.cipher.encrypt(&aad(id, kind), value.as_bytes())?);
        let mut items = self.items.lock().unwrap();
        if let Some(entry) = items.entry(id).or_insert_with(|| json!({})).as_object_mut() {
            entry.insert(kind.into(), data.into());
        }
        self.save(&items)?;
        Ok(true)
    }

    pub fn remove(&self, id: &str, kind: Option<&str>) -> Result<bool> {
        let mut items = self.items.lock().unwrap();
        let Some(entry) = items.get_mut(id).and_then(Value::as_object_mut) else { return Ok(false) };
        if let Some(kind) = kind {
            entry.shift_remove(kind);
        }
        if kind.is_none() || entry.is_empty() {
            items.shift_remove(id);
        }
        self.save(&items)?;
        Ok(true)
    }

    pub fn copy(&self, from: &str, to: &str) -> Result<()> {
        for kind in KINDS {
            if let Some(value) = self.get(from, kind) {
                self.set(to, kind, &value)?;
            }
        }
        Ok(())
    }
}

/// The encryption of this system.
#[allow(clippy::default_constructed_unit_structs)] /* a unit struct on Windows only */
pub fn system() -> Arc<dyn Cipher> {
    Arc::new(platform::System::default())
}

/// A 32-byte key with AES-256-GCM; the value is the nonce followed by the sealed text.
pub mod sealed {
    use crate::Result;
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    use zeroize::Zeroizing;

    pub fn encrypt(key: &[u8; 32], aad: &str, plain: &[u8]) -> Result<Vec<u8>> {
        let nonce: [u8; 12] = crate::js::random();
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
        let sealed =
            cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: plain, aad: aad.as_bytes() }).map_err(|_| "Encryption failed")?;
        Ok([nonce.as_slice(), &sealed].concat())
    }

    pub fn decrypt(key: &[u8; 32], aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        let (nonce, sealed) = data.split_at_checked(12)?;
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
        cipher.decrypt(Nonce::from_slice(nonce), Payload { msg: sealed, aad: aad.as_bytes() }).ok().map(Zeroizing::new)
    }
}

/// DPAPI, per value: only this account on this computer can read it.
#[cfg(windows)]
pub mod platform {
    use crate::Result;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};
    use zeroize::{Zeroize, Zeroizing};

    /// Keeps other programs from reading a value by accident, and binds it to its server and
    /// kind; not a secret.
    fn entropy(aad: &str) -> Vec<u8> {
        format!("io.github.fanferly.dermaga.next/secrets/v2/{aad}").into_bytes()
    }

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr().cast_mut() }
    }

    fn run(data: &[u8], entropy: Option<&[u8]>, protect: bool) -> Option<Zeroizing<Vec<u8>>> {
        let input = blob(data);
        let entropy = entropy.map(blob);
        let extra = entropy.as_ref().map_or(std::ptr::null(), std::ptr::from_ref);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: the blobs point at live slices; the output is copied, wiped and freed once.
        unsafe {
            let ok = if protect {
                CryptProtectData(&input, std::ptr::null(), extra, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(
                    &input,
                    std::ptr::null_mut(),
                    extra,
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut out,
                )
            };
            if ok == 0 || out.pbData.is_null() {
                return None;
            }
            let bytes = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
            let copy = Zeroizing::new(bytes.to_vec());
            bytes.zeroize();
            LocalFree(out.pbData.cast());
            Some(copy)
        }
    }

    /// What DPAPI protected without entropy, as Electron does it.
    pub fn unprotect_plain(data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        run(data, None, false)
    }

    #[derive(Default)]
    pub struct System;

    impl super::Cipher for System {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, aad: &str, plain: &[u8]) -> Result<Vec<u8>> {
            run(plain, Some(&entropy(aad)), true).map(|d| d.to_vec()).ok_or_else(|| "Windows could not encrypt the value".into())
        }
        fn decrypt(&self, aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
            run(data, Some(&entropy(aad)), false)
        }
    }
}

/// A random key kept in the Secret Service (the desktop's keyring).
#[cfg(not(windows))]
pub mod platform {
    use super::sealed;
    use crate::Result;
    use secret_service::blocking::SecretService;
    use secret_service::EncryptionType;
    use std::collections::HashMap;
    use std::sync::OnceLock;
    use zeroize::Zeroizing;

    fn attributes() -> HashMap<&'static str, &'static str> {
        HashMap::from([("application", "io.github.fanferly.dermaga.next"), ("purpose", "secrets-key")])
    }

    fn keyring_key() -> Option<Zeroizing<[u8; 32]>> {
        let service = SecretService::connect(EncryptionType::Dh).ok()?;
        let collection = service.get_default_collection().ok()?;
        if collection.is_locked().ok()? {
            collection.unlock().ok()?;
        }
        let found = collection.search_items(attributes()).ok()?;
        let secret = match found.first() {
            Some(item) => {
                if item.is_locked().ok()? {
                    item.unlock().ok()?;
                }
                Zeroizing::new(item.get_secret().ok()?)
            }
            None => {
                let secret = Zeroizing::new(crate::js::random::<32>().to_vec());
                collection
                    .create_item(
                        "Key for saved passwords (io.github.fanferly.dermaga.next)",
                        attributes(),
                        &secret,
                        false,
                        "application/octet-stream",
                    )
                    .ok()?;
                secret
            }
        };
        let key: [u8; 32] = secret.as_slice().try_into().ok()?;
        Some(Zeroizing::new(key))
    }

    #[derive(Default)]
    pub struct System {
        key: OnceLock<Option<Zeroizing<[u8; 32]>>>,
    }

    impl System {
        fn key(&self) -> Option<&[u8; 32]> {
            /* On its own thread: the keyring library starts an executor of its own. */
            let key = self.key.get_or_init(|| std::thread::spawn(keyring_key).join().ok().flatten());
            key.as_deref()
        }
    }

    impl super::Cipher for System {
        fn available(&self) -> bool {
            self.key().is_some()
        }
        fn encrypt(&self, aad: &str, plain: &[u8]) -> Result<Vec<u8>> {
            sealed::encrypt(self.key().ok_or("Secure storage is not available")?, aad, plain)
        }
        fn decrypt(&self, aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
            sealed::decrypt(self.key()?, aad, data)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixed(bool);
    impl Cipher for Fixed {
        fn available(&self) -> bool {
            self.0
        }
        fn encrypt(&self, aad: &str, plain: &[u8]) -> Result<Vec<u8>> {
            sealed::encrypt(&[7; 32], aad, plain)
        }
        fn decrypt(&self, aad: &str, data: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
            sealed::decrypt(&[7; 32], aad, data)
        }
    }

    #[test]
    fn values_are_sealed_and_bound_to_their_place() {
        let dir = std::env::temp_dir().join(format!("secrets-{}", crate::js::new_id()));
        let file = dir.join("secrets.json");
        let notify: Notify = Arc::new(|_| {});
        let none = Secrets::open(file.clone(), Arc::new(Fixed(false)), &notify).unwrap();
        assert!(!none.set("a", "password", "invented-secret").unwrap() && !file.exists());

        let secrets = Secrets::open(file.clone(), Arc::new(Fixed(true)), &notify).unwrap();
        assert!(secrets.set("a", "password", "invented-secret-é").unwrap());
        assert!(secrets.set("a", "other", "x").is_err());
        assert!(!std::fs::read_to_string(&file).unwrap().contains("invented-secret"));
        assert_eq!(secrets.get("a", "password").unwrap().as_str(), "invented-secret-é");
        secrets.copy("a", "b").unwrap();
        assert_eq!(secrets.get("b", "password").unwrap().as_str(), "invented-secret-é");
        assert_eq!(secrets.has("b"), (true, false));

        /* A value moved to another server or kind in the file is not opened. */
        let text = std::fs::read_to_string(&file).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        let moved =
            json!({ "version": 2, "items": { "c": value["items"]["a"].clone(), "a": { "passphrase": value["items"]["a"]["password"] } } });
        std::fs::write(&file, moved.to_string()).unwrap();
        let again = Secrets::open(file.clone(), Arc::new(Fixed(true)), &notify).unwrap();
        assert!(again.get("c", "password").is_none() && again.get("a", "passphrase").is_none());

        assert!(again.remove("c", Some("password")).unwrap() && !again.remove("c", None).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_round_trip() {
        let cipher = system();
        let sealed = cipher.encrypt("x", b"invented-secret").unwrap();
        assert!(!sealed.windows(8).any(|w| w == b"invented"));
        assert_eq!(cipher.decrypt("x", &sealed).unwrap().as_slice(), b"invented-secret");
        assert!(cipher.decrypt("y", &sealed).is_none(), "opened for another server");
        assert!(platform::unprotect_plain(&sealed).is_none(), "opened without the entropy");
    }
}
