// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! What russh can do with a server that only has old algorithms. The app itself offers none
//! of them: this records what would be possible behind a setting.
#![cfg(target_os = "linux")]
mod common;

use common::*;
use russh::client;
use russh::keys::{Algorithm, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{cipher, kex, mac, ChannelMsg, Preferred};
use std::sync::Arc;

struct Trusting;

impl client::Handler for Trusting {
    type Error = russh::Error;
    async fn check_server_key(&mut self, _: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

struct Case {
    name: &'static str,
    server: &'static [&'static str],
    kex: Option<kex::Name>,
    cipher: Option<cipher::Name>,
    mac: Option<mac::Name>,
    ssh_rsa: bool,
}

/// Signs in with an RSA key and runs a command; `legacy` adds the old algorithms.
async fn attempt(server: &Sshd, case: &Case, legacy: bool) -> Result<(), String> {
    let mut config = client::Config::default();
    if legacy {
        let mut p = Preferred::DEFAULT;
        if let Some(name) = case.kex {
            let mut list = p.kex.to_vec();
            list.insert(0, name);
            p.kex = list.into();
        }
        if let Some(name) = case.cipher {
            let mut list = p.cipher.to_vec();
            list.push(name);
            p.cipher = list.into();
        }
        if let Some(name) = case.mac {
            let mut list = p.mac.to_vec();
            list.push(name);
            p.mac = list.into();
        }
        if case.ssh_rsa {
            let mut list = p.key.to_vec();
            list.push(Algorithm::Rsa { hash: None });
            p.key = list.into();
        }
        config.preferred = p;
    }
    let text = |e: russh::Error| e.to_string();
    let mut handle = client::connect(Arc::new(config), ("127.0.0.1", server.port), Trusting).await.map_err(text)?;
    let key = russh::keys::load_secret_key(server.dir.join("client_rsa"), None).map_err(|e| e.to_string())?;
    /* A server that only knows ssh-rsa needs a SHA-1 signature from the client too. */
    let hash = if case.ssh_rsa && legacy { None } else { Some(russh::keys::HashAlg::Sha256) };
    let signed = handle.authenticate_publickey(&server.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await.map_err(text)?;
    if !signed.success() {
        return Err("the key signature was refused".into());
    }
    let mut channel = handle.channel_open_session().await.map_err(text)?;
    channel.exec(true, "echo legacy-ok").await.map_err(text)?;
    let mut out = Vec::new();
    while let Some(message) = channel.wait().await {
        if let ChannelMsg::Data { data } = message {
            out.extend_from_slice(&data);
        }
    }
    if out.starts_with(b"legacy-ok") {
        Ok(())
    } else {
        Err("no output".into())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn old_algorithms() {
    if !possible() {
        return;
    }
    const RSA_HOST: &str = "HostKeyAlgorithms +ssh-rsa";
    let case = |name, server, kex, cipher, mac, ssh_rsa| Case { name, server, kex, cipher, mac, ssh_rsa };
    let cases = [
        case("diffie-hellman-group14-sha1", &["KexAlgorithms diffie-hellman-group14-sha1"], Some(kex::DH_G14_SHA1), None, None, false),
        case("diffie-hellman-group1-sha1", &["KexAlgorithms diffie-hellman-group1-sha1"], Some(kex::DH_G1_SHA1), None, None, false),
        case("ssh-rsa (host and user key)", &["HostKeyAlgorithms ssh-rsa", "PubkeyAcceptedAlgorithms ssh-rsa"], None, None, None, true),
        case("aes128-cbc", &["Ciphers aes128-cbc"], None, Some(cipher::AES_128_CBC), None, false),
        case("aes192-cbc", &["Ciphers aes192-cbc"], None, Some(cipher::AES_192_CBC), None, false),
        case("aes256-cbc", &["Ciphers aes256-cbc"], None, Some(cipher::AES_256_CBC), None, false),
        case("hmac-sha1", &["Ciphers aes128-ctr", "MACs hmac-sha1"], None, None, Some(mac::HMAC_SHA1), false),
        case(
            "all of them at once",
            &[
                "KexAlgorithms diffie-hellman-group1-sha1",
                "HostKeyAlgorithms ssh-rsa",
                "PubkeyAcceptedAlgorithms ssh-rsa",
                "Ciphers aes128-cbc",
                "MACs hmac-sha1",
            ],
            Some(kex::DH_G1_SHA1),
            Some(cipher::AES_128_CBC),
            Some(mac::HMAC_SHA1),
            true,
        ),
    ];
    let mut server = Sshd::start(Options::default());
    server.client_key("client_rsa", &["-t", "rsa", "-b", "2048"], "");
    server.keygen("host_rsa", &["-t", "rsa", "-b", "2048"], "");
    let mut failed = Vec::new();
    println!("| server offers only | prototype as built | russh with it switched on |");
    println!("|---|---|---|");
    for c in &cases {
        let mut extra: Vec<String> = c.server.iter().map(|s| s.to_string()).collect();
        if !extra.iter().any(|l| l.starts_with("HostKeyAlgorithms")) {
            extra.push(RSA_HOST.into());
        }
        server.serve(Options { host_key: "host_rsa", keyboard_only: false, extra });
        let file = server.dir.join(format!("client_rsa_{}", c.name.len()));
        let as_built = server
            .connect(
                key_auth(&server.dir.join("client_rsa"), ""),
                Arc::new(dermaga_proto_core::knownhosts::KnownHosts::open(file).unwrap()),
                trusting().0,
            )
            .await;
        let built = match as_built {
            Ok(connection) => {
                connection.close().await;
                "connects".to_string()
            }
            Err(e) => format!("fails: {e}"),
        };
        let switched = match attempt(&server, c, true).await {
            Ok(()) => "works".to_string(),
            Err(e) => {
                failed.push(format!("{}: {e}", c.name));
                format!("FAILS: {e}")
            }
        };
        println!("| {} | {built} | {switched} |", c.name);
    }
    println!("Not working even when switched on: {failed:?}");
}
