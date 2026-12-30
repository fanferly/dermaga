// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Can Rust read what Electron's safeStorage wrote on Windows? (The key of the profile is
//! protected by DPAPI; each value is "v10", a nonce and AES-256-GCM.) Only the throwaway
//! profile made by scripts/make-secret.js is read, never Dermaga's own data.

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};

fn open(key: &[u8], blob: &[u8]) -> Result<String, String> {
    let rest = blob.strip_prefix(b"v10").ok_or_else(|| format!("unknown format {:?}", &blob[..blob.len().min(3)]))?;
    if rest.len() < 12 + 16 {
        return Err("too short".into());
    }
    let (nonce, sealed) = rest.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "wrong key length")?;
    let plain = cipher.decrypt(Nonce::from_slice(nonce), sealed).map_err(|_| "decryption failed")?;
    String::from_utf8(plain).map_err(|_| "not text".into())
}

#[test]
fn value_layout() {
    let key = [7u8; 32];
    let nonce = [9u8; 12];
    let mut blob = b"v10".to_vec();
    blob.extend_from_slice(&nonce);
    blob.extend(Aes256Gcm::new_from_slice(&key).unwrap().encrypt(Nonce::from_slice(&nonce), "héllo".as_bytes()).unwrap());
    assert_eq!(open(&key, &blob).unwrap(), "héllo");
    assert!(open(&[1u8; 32], &blob).is_err());
    assert!(open(&key, b"v20abc").is_err());
}

#[cfg(windows)]
fn unprotect(data: &[u8]) -> Vec<u8> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr().cast_mut() };
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let ok = unsafe { CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out) };
    assert!(ok != 0, "CryptUnprotectData failed");
    let plain = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe { LocalFree(out.pbData.cast()) };
    plain
}

#[cfg(windows)]
#[test]
fn reads_what_electron_wrote() {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    let Some(dir) = std::env::var_os("PROTO_SAFE_DIR").map(std::path::PathBuf::from) else {
        eprintln!("SKIPPED: PROTO_SAFE_DIR is not set");
        return;
    };
    let json = |name: &str| -> serde_json::Value { serde_json::from_slice(&std::fs::read(dir.join(name)).expect(name)).expect(name) };
    let state = json("Local State");
    let wrapped = STANDARD.decode(state["os_crypt"]["encrypted_key"].as_str().expect("os_crypt.encrypted_key")).unwrap();
    let key = unprotect(wrapped.strip_prefix(b"DPAPI").expect("a DPAPI key"));
    let secrets = json("secrets.json");
    for (kind, expected) in [("password", "invented-password-é-✓"), ("passphrase", "invented passphrase")] {
        let blob = STANDARD.decode(secrets["invented-server"][kind].as_str().expect(kind)).unwrap();
        assert_eq!(open(&key, &blob).unwrap(), expected);
        println!("{kind}: read by Rust");
    }
}
