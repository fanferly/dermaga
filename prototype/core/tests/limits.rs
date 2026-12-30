// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A server that asks too much is left. OpenSSH cannot be made to do this, so the server is
//! russh's own.

use dermaga_proto_core::knownhosts::KnownHosts;
use dermaga_proto_core::ssh::{self, Asker, Auth};
use russh::keys::ssh_key::LineEnding;
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{self, Auth as Reply};
use russh::{MethodKind, MethodSet};
use std::borrow::Cow;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use zeroize::Zeroizing;

struct Greedy {
    prompts: usize,
}

impl server::Handler for Greedy {
    type Error = russh::Error;

    async fn auth_keyboard_interactive<'a>(&'a mut self, _: &str, _: &str, _: Option<server::Response<'a>>) -> Result<Reply, Self::Error> {
        let prompts: Vec<(Cow<'static, str>, bool)> = (0..self.prompts).map(|_| (Cow::from("Code\u{202e}\x1b[2J: "), false)).collect();
        Ok(Reply::Partial { name: "again".into(), instructions: "x".repeat(10_000).into(), prompts: prompts.into() })
    }
}

async fn serve(prompts: usize) -> u16 {
    let key = PrivateKey::random(&mut russh::keys::key::safe_rng(), Algorithm::Ed25519).unwrap();
    let _ = key.to_openssh(LineEnding::LF);
    let mut config = server::Config::default();
    config.methods = MethodSet::from(&[MethodKind::KeyboardInteractive][..]);
    config.keys = vec![key];
    config.auth_rejection_time = std::time::Duration::ZERO;
    let config = Arc::new(config);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        if let Ok(session) = server::run_stream(config, stream, Greedy { prompts }).await {
            let _ = session.await;
        }
    });
    port
}

async fn attempt(prompts: usize) -> (String, usize, usize) {
    let port = serve(prompts).await;
    let file = std::env::temp_dir().join(format!("proto-known-{}-{prompts}.json", std::process::id()));
    let known = Arc::new(KnownHosts::open(file.clone()).unwrap());
    let asked = Arc::new(AtomicUsize::new(0));
    let longest = Arc::new(AtomicUsize::new(0));
    let (a, l) = (asked.clone(), longest.clone());
    let ask: Asker = Arc::new(move |question| {
        if let ssh::Question::Keyboard { instructions, prompts, .. } = &question {
            a.fetch_add(1, Ordering::SeqCst);
            l.fetch_max(instructions.len(), Ordering::SeqCst);
            assert!(prompts.iter().all(|p| p.prompt == "Code[2J: "), "text is cleaned");
        }
        Box::pin(async { Some(vec![Zeroizing::new("1".to_string())]) })
    });
    let target = ssh::target("127.0.0.1", port.into(), "nobody", Auth::Password(Zeroizing::new("x".into()))).unwrap();
    let error = ssh::connect(target, known, ask).await.err().unwrap();
    let _ = std::fs::remove_file(file);
    (error, asked.load(Ordering::SeqCst), longest.load(Ordering::SeqCst))
}

#[tokio::test(flavor = "multi_thread")]
async fn no_more_than_ten_rounds() {
    let (error, asked, longest) = attempt(1).await;
    assert!(error.contains("more than 10 times"), "{error}");
    assert_eq!((asked, longest), (10, 2000));
}

#[tokio::test(flavor = "multi_thread")]
async fn no_more_than_ten_questions() {
    let (error, asked, _) = attempt(11).await;
    assert!(error.contains("asked 11 questions"), "{error}");
    assert_eq!(asked, 0);
}
