// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
#![cfg(target_os = "linux")]
mod common;

use common::*;
use dermaga_proto_core::flow::{pump, Flow, HIGH_WATER};
use dermaga_proto_core::sftp::Sftp;
use dermaga_proto_core::ssh::{Auth, Connection, Input};
use dermaga_proto_core::transfer::{self, CANCELLED};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

struct Shell {
    input: mpsc::UnboundedSender<Input>,
    seen: Arc<Mutex<Vec<u8>>>,
    flow: Arc<Flow>,
    ended: tokio::task::JoinHandle<String>,
}

async fn shell(connection: &Connection, auto_ack: bool) -> Shell {
    let (input, input_rx) = mpsc::unbounded_channel();
    let (out_tx, out_rx) = mpsc::channel(8);
    let done = connection.shell(80, 24, input_rx, out_tx).await.unwrap();
    let flow = Arc::new(Flow::default());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (f, s) = (flow.clone(), seen.clone());
    tokio::spawn(pump(out_rx, flow.clone(), move |batch| {
        s.lock().unwrap().extend_from_slice(&batch);
        if auto_ack {
            f.ack(batch.len());
        }
    }));
    Shell { input, seen, flow, ended: tokio::spawn(done) }
}

impl Shell {
    fn send(&self, line: &str) {
        self.input.send(Input::Data(format!("{line}\n").into_bytes())).unwrap();
    }

    async fn expect(&self, text: &str) {
        let start = Instant::now();
        while !String::from_utf8_lossy(&self.seen.lock().unwrap()).contains(text) {
            assert!(start.elapsed() < Duration::from_secs(30), "no {text:?} in {:?}", String::from_utf8_lossy(&self.seen.lock().unwrap()));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn password_shell_resize_and_host_keys() {
    if !possible() {
        return;
    }
    let mut server = Sshd::start(Options::default());
    let known = server.known();

    let (ask, asked) = trusting();
    let connection = server.connect(server.password_auth(), known.clone(), ask).await.unwrap();
    assert!(asked.lock().unwrap()[0].starts_with("hostkey SHA256:"));
    let expected = run("ssh-keygen", &["-l", "-E", "sha256", "-f", server.dir.join("host_ed25519.pub").to_str().unwrap()]);
    assert!(expected.contains(asked.lock().unwrap()[0].strip_prefix("hostkey ").unwrap()), "{expected}");
    let terminal = shell(&connection, true).await;
    terminal.send("echo mark-$((40+2)) héllo-✓; stty size");
    terminal.expect("mark-42 héllo-✓").await;
    terminal.expect("24 80").await;
    terminal.input.send(Input::Resize(132, 43)).unwrap();
    terminal.send("stty size");
    terminal.expect("43 132").await;
    terminal.send("exit 3");
    assert_eq!(terminal.ended.await.unwrap(), "Session ended (exit 3)");

    /* The saved key is not asked about again. */
    let (ask, asked) = trusting();
    server.connect(server.password_auth(), server.known(), ask).await.unwrap().close().await;
    assert!(asked.lock().unwrap().is_empty());

    let wrong = Auth::Password(Zeroizing::new("not it".into()));
    let error = server.connect(wrong, server.known(), trusting().0).await.err().unwrap();
    assert_eq!(error, "Authentication failed");

    let refusing: dermaga_proto_core::ssh::Asker = Arc::new(|_| Box::pin(async { None }));
    let empty = Arc::new(dermaga_proto_core::knownhosts::KnownHosts::open(server.dir.join("other.json")).unwrap());
    let error = server.connect(server.password_auth(), empty.clone(), refusing).await.err().unwrap();
    assert_eq!(error, "Host key was not trusted");
    assert!(empty.get("127.0.0.1", server.port).is_none());

    server.serve(Options { host_key: "host_other", ..Default::default() });
    let before = server.known().get("127.0.0.1", server.port).unwrap();
    let (ask, asked) = trusting();
    let error = server.connect(server.password_auth(), server.known(), ask).await.err().unwrap();
    assert!(error.starts_with("Host key has CHANGED"), "{error}");
    assert!(asked.lock().unwrap().is_empty(), "a changed key is not a question");
    assert_eq!(server.known().get("127.0.0.1", server.port).unwrap(), before);
    assert!(!server.log().contains("Accepted"), "nothing was signed in to");
}

#[tokio::test(flavor = "multi_thread")]
async fn keyboard_interactive() {
    if !possible() {
        return;
    }
    let server = Sshd::start(Options { keyboard_only: true, ..Default::default() });
    let (ask, asked) = trusting();
    let connection = server.connect(server.password_auth(), server.known(), ask).await.unwrap();
    /* The one password question is answered from the form. */
    assert_eq!(asked.lock().unwrap().len(), 1);
    connection.close().await;
    let wrong = Auth::Password(Zeroizing::new("not it".into()));
    assert!(server.connect(wrong, server.known(), trusting().0).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn keys() {
    if !possible() {
        return;
    }
    let server = Sshd::start(Options::default());
    let kinds: [(&str, &[&str], &str); 7] = [
        ("ed", &["-t", "ed25519"], ""),
        ("ed_locked", &["-t", "ed25519"], "key phrase 1"),
        ("rsa", &["-t", "rsa", "-b", "3072"], ""),
        ("rsa_locked", &["-t", "rsa", "-b", "2048"], "key phrase 1"),
        ("rsa_pem", &["-t", "rsa", "-b", "2048", "-m", "PEM"], ""),
        ("rsa_pem_locked", &["-t", "rsa", "-b", "2048", "-m", "PEM"], "key phrase 1"),
        ("ecdsa", &["-t", "ecdsa"], ""),
    ];
    let mut failed = Vec::new();
    for (name, kind, passphrase) in kinds {
        let path = server.client_key(name, kind, passphrase);
        match server.connect(key_auth(&path, passphrase), server.known(), trusting().0).await {
            Ok(c) => c.close().await,
            Err(e) => failed.push(format!("{name}: {e}")),
        }
        if !passphrase.is_empty() {
            let none = server.connect(key_auth(&path, ""), server.known(), trusting().0).await.err().unwrap();
            assert!(none.contains("passphrase"), "{name}: {none}");
            assert!(server.connect(key_auth(&path, "wrong one"), server.known(), trusting().0).await.is_err());
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
    /* RSA signs with SHA-2 only. */
    assert!(!server.log().contains("ssh-rsa "), "{}", server.log());
    let other = server.keygen("stranger", &["-t", "ed25519"], "");
    let error = server.connect(key_auth(&other, ""), server.known(), trusting().0).await.err().unwrap();
    assert_eq!(error, "The server rejected this key");
    let missing = server.connect(key_auth(&server.dir.join("nothing"), ""), server.known(), trusting().0).await.err().unwrap();
    assert!(missing.starts_with("Cannot use key file \"nothing\""), "{missing}");
}

#[tokio::test(flavor = "multi_thread")]
async fn output_is_held_back_and_a_lost_server_is_seen() {
    if !possible() {
        return;
    }
    let server = Sshd::start(Options::default());
    let connection = server.login().await;
    let terminal = shell(&connection, false).await;
    terminal.send("stty -echo; printf 'go\\n'; head -c 20000000 /dev/zero | tr '\\0' a; printf 'tail-%s\\n' end");
    tokio::time::sleep(Duration::from_secs(3)).await;
    let held = terminal.seen.lock().unwrap().len();
    assert!((HIGH_WATER / 2..HIGH_WATER + 256 * 1024).contains(&held), "{held}");
    /* SFTP on the same connection goes on while the terminal waits. */
    let sftp = connection.sftp().await.unwrap();
    assert!(!sftp.home().await.unwrap().is_empty());
    while !terminal.seen.lock().unwrap().windows(8).rev().take(4096).any(|w| w == b"tail-end") {
        terminal.flow.ack(terminal.flow.unacked());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(terminal.seen.lock().unwrap().len() > 20_000_000);
    terminal.flow.ack(terminal.flow.unacked());

    run("pkill", &["-KILL", "-u", &server.user]);
    let note = tokio::time::timeout(Duration::from_secs(10), terminal.ended).await.expect("the end is noticed").unwrap();
    assert!(!note.is_empty(), "{note}");
}

async fn sftp_of(server: &Sshd) -> (Connection, Sftp) {
    let connection = server.login().await;
    let sftp = connection.sftp().await.unwrap();
    (connection, sftp)
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_twenty_thousand_files() {
    if !possible() {
        return;
    }
    let server = Sshd::start(Options::default());
    let many = server.home.join("many");
    std::fs::create_dir(&many).unwrap();
    for i in 0..20_000 {
        std::fs::File::create(many.join(format!("file-{i:05}.txt"))).unwrap();
    }
    std::fs::create_dir(many.join("sub")).unwrap();
    std::os::unix::fs::symlink("sub", many.join("to-sub")).unwrap();
    std::fs::write(many.join(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(b"caf\xe9.txt")), "x").unwrap();
    server.own(&many);
    let (_connection, sftp) = sftp_of(&server).await;
    let home = sftp.home().await.unwrap();
    assert_eq!(home, server.home.to_str().unwrap());
    let start = Instant::now();
    let listing = sftp.list(&format!("{home}/many")).await.unwrap();
    eprintln!("listed {} entries in {:?}", listing.entries.len(), start.elapsed());
    assert_eq!(listing.entries.len(), 20_003);
    assert!(!listing.truncated);
    let by_name = |n: &str| listing.entries.iter().find(|e| e.name == n).unwrap();
    assert_eq!(by_name("sub").kind, "dir");
    assert_eq!(by_name("to-sub").kind, "link");
    assert!(listing.entries.iter().any(|e| e.unreadable));
    assert_eq!(sftp.list("/no/such/folder").await.err().unwrap(), "File or folder not found");
    assert!(sftp.list("many").await.is_err());
}

fn random_file(path: &Path, size: usize) {
    let mut out = std::fs::File::create(path).unwrap();
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    let mut block = vec![0u8; 1 << 16];
    let mut left = size;
    while left > 0 {
        for chunk in block.chunks_mut(8) {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            chunk.copy_from_slice(&x.to_le_bytes()[..chunk.len()]);
        }
        let n = left.min(block.len());
        out.write_all(&block[..n]).unwrap();
        left -= n;
    }
}

fn hash(path: &Path) -> Vec<u8> {
    Sha256::digest(std::fs::read(path).unwrap()).to_vec()
}

fn names(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    out.sort();
    out
}

#[tokio::test(flavor = "multi_thread")]
async fn transfers_match_and_cancel_leaves_nothing() {
    if !possible() {
        return;
    }
    let server = Sshd::start(Options::default());
    let (local, remote) = (server.dir.join("local"), server.home.join("remote"));
    std::fs::create_dir(&local).unwrap();
    std::fs::create_dir(&remote).unwrap();
    random_file(&local.join("up.bin"), 20 * 1024 * 1024 + 12_345);
    random_file(&local.join("empty.bin"), 0);
    server.own(&remote);
    let (_connection, sftp) = sftp_of(&server).await;
    let at = |n: &str| format!("{}/{n}", remote.display());
    let stop = AtomicBool::new(false);
    let mut last = 0;
    let mut note = |p: transfer::Progress| last = p.done;

    transfer::upload(&sftp, &local.join("up.bin"), &at("up.bin"), &stop, &mut note).await.unwrap();
    assert_eq!(hash(&local.join("up.bin")), hash(&remote.join("up.bin")));
    assert_eq!(last, 20 * 1024 * 1024 + 12_345);
    let mut note = |_: transfer::Progress| {};
    transfer::upload(&sftp, &local.join("empty.bin"), &at("empty.bin"), &stop, &mut note).await.unwrap();
    let again = transfer::upload(&sftp, &local.join("empty.bin"), &at("up.bin"), &stop, &mut note).await;
    assert_eq!(again.err().unwrap(), "A file with this name already exists on the server");
    assert_eq!(names(&remote), ["empty.bin", "up.bin"]);

    transfer::download(&sftp, &at("up.bin"), &local.join("down.bin"), false, &stop, &mut note).await.unwrap();
    assert_eq!(hash(&local.join("up.bin")), hash(&local.join("down.bin")));
    let time = |p: &Path| std::fs::metadata(p).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    assert_eq!(time(&local.join("down.bin")), time(&local.join("up.bin")));
    assert!(transfer::download(&sftp, &at("empty.bin"), &local.join("down.bin"), false, &stop, &mut note).await.is_err());
    transfer::download(&sftp, &at("empty.bin"), &local.join("down.bin"), true, &stop, &mut note).await.unwrap();
    assert_eq!(std::fs::metadata(local.join("down.bin")).unwrap().len(), 0);

    /* A ".part" of somebody else is left alone. */
    std::fs::write(local.join("other.bin.part"), "keep").unwrap();
    transfer::download(&sftp, &at("up.bin"), &local.join("other.bin"), false, &stop, &mut note).await.unwrap();
    assert_eq!(std::fs::read(local.join("other.bin.part")).unwrap(), b"keep");

    random_file(&local.join("big.bin"), 100 * 1024 * 1024);
    let before = names(&local);
    for direction in ["up", "down"] {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let mut cancel_midway = move |p: transfer::Progress| {
            if p.done > 0 {
                flag.store(true, Ordering::SeqCst);
            }
        };
        let result = if direction == "up" {
            transfer::upload(&sftp, &local.join("big.bin"), &at("big.bin"), &stop, &mut cancel_midway).await
        } else {
            std::fs::copy(local.join("big.bin"), remote.join("source.bin")).unwrap();
            server.own(&remote);
            transfer::download(&sftp, &at("source.bin"), &local.join("big-copy.bin"), false, &stop, &mut cancel_midway).await
        };
        assert_eq!(result.expect_err(direction), CANCELLED);
    }
    assert_eq!(names(&local), before);
    assert_eq!(names(&remote), ["empty.bin", "source.bin", "up.bin"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn local_shell_runs_and_ends() {
    use dermaga_proto_core::local;
    let shells = local::shells();
    let shell = shells.first().expect("a shell");
    assert!(shell.file.is_absolute());
    let (input, input_rx) = mpsc::unbounded_channel();
    let (out_tx, mut out_rx) = mpsc::channel(8);
    let (end_tx, end_rx) = tokio::sync::oneshot::channel();
    let _local = local::open(shell, Path::new("/tmp"), 80, 24, input_rx, out_tx, move |note| {
        let _ = end_tx.send(note);
    })
    .unwrap();
    input.send(Input::Data(b"echo local-$((6*7)); exit 0\n".to_vec())).unwrap();
    let mut seen = Vec::new();
    while let Ok(Some(data)) = tokio::time::timeout(Duration::from_secs(10), out_rx.recv()).await {
        seen.extend(data);
    }
    assert!(String::from_utf8_lossy(&seen).contains("local-42"));
    assert_eq!(end_rx.await.unwrap(), "Process ended (exit 0)");
}
