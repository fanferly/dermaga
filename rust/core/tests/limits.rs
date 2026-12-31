// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A server that asks too much is left. OpenSSH cannot be made to do this, so the server is
//! russh's own.
mod common;

use common::Harness;
use russh::server::{self, Auth as Reply};
use russh::{MethodKind, MethodSet};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::sync::Arc;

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
    let key = russh::keys::PrivateKey::random(&mut russh::keys::key::safe_rng(), russh::keys::Algorithm::Ed25519).unwrap();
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

/// Returns the note under the terminal, how often the user was asked and the longest text.
async fn attempt(prompts: usize) -> (String, usize, usize) {
    let port = serve(prompts).await;
    let data = std::env::temp_dir().join(format!("dnext-limits-{}-{prompts}", std::process::id()));
    let h = Harness::new(data.clone());
    h.answer(|kind, data| {
        Some(match kind {
            "hostkey" => json!(true),
            "password" => json!({ "value": "x" }),
            "keyboard" => {
                assert_eq!(data["prompts"][0]["prompt"], "Code[2J: ", "text is cleaned");
                json!(["1"])
            }
            _ => Value::Null,
        })
    });
    let input = json!({ "host": "127.0.0.1", "port": port, "username": "nobody", "auth": "ask" });
    let id = h.ok("server:save", json!([input, null])).await;
    let (_, status, note) = h.connect(id.as_str().unwrap()).await;
    assert_eq!(status, "error");
    let seen = h.seen.lock().unwrap();
    let keyboard: Vec<_> = seen.questions.iter().filter(|(k, _)| k == "keyboard").collect();
    let longest = keyboard.iter().map(|(_, d)| d["instructions"].as_str().unwrap().len()).max().unwrap_or(0);
    let _ = std::fs::remove_dir_all(data);
    (note, keyboard.len(), longest)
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
