// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Sessions against a real OpenSSH server, driven through the same channels as the page.
#![cfg(target_os = "linux")]
mod common;

use common::*;
use serde_json::{json, Value};
use std::time::Duration;

fn harness(sshd: &Sshd, name: &str) -> Harness {
    Harness::new(sshd.dir.join(name))
}

macro_rules! need_sshd {
    () => {
        if !possible() {
            return;
        }
    };
}

#[tokio::test(flavor = "multi_thread")]
async fn saved_password_shell_resize_reconnect_and_host_keys() {
    need_sshd!();
    let mut sshd = Sshd::start(Options::default());
    let h = harness(&sshd, "a");
    let server = h.server(&sshd, json!({}), json!({ "password": sshd.password })).await;
    let (tab, status, _) = h.connect(&server).await;
    assert_eq!(status, "connected");
    assert_eq!(h.asked(), ["hostkey"], "the saved password is not asked for");
    let expected = run("ssh-keygen", &["-l", "-E", "sha256", "-f", sshd.dir.join("host_ed25519.pub").to_str().unwrap()]);
    let asked = h.seen.lock().unwrap().questions[0].1.clone();
    assert!(expected.contains(asked["fingerprint"].as_str().unwrap()), "{asked}");
    assert_eq!((asked["host"].as_str(), asked["name"].as_str()), (Some("127.0.0.1"), Some("Invented")));

    h.type_line(&tab, "echo mark-$((40+2)) héllo-✓; stty size");
    h.output(&tab, "mark-42 héllo-✓").await;
    h.output(&tab, "24 80").await;
    h.send("session:resize", json!([tab, 132, 43]));
    h.type_line(&tab, "stty size");
    h.output(&tab, "43 132").await;
    let before = h.statuses(&tab);
    h.type_line(&tab, "exit 3");
    assert_eq!(h.settled(&tab, before).await, ("closed".into(), "Session ended (exit 3)".into()));

    h.forget();
    assert_eq!(h.reconnect(&tab).await.0, "connected");
    assert!(h.asked().is_empty(), "the trusted key is not asked about again");
    let before = h.statuses(&tab);
    run("pkill", &["-KILL", "-u", &sshd.user]);
    let (status, note) = h.settled(&tab, before).await;
    assert_eq!(status, "closed", "{note}");
    assert!(note.starts_with("Session ended") || note == "Connection lost", "{note}");

    sshd.serve(Options { host_key: "host_other", ..Default::default() });
    h.forget();
    h.answer(|_, _| Some(Value::Null));
    let trusted = h.ok("hostkeys:list", json!([])).await;
    let (status, note) = h.reconnect(&tab).await;
    assert_eq!((status.as_str(), note.as_str()), ("error", "Host key has CHANGED. Connection refused."));
    let (kind, data) = h.seen.lock().unwrap().questions[0].clone();
    assert_eq!(kind, "hostkey-changed");
    assert_eq!(data["oldFingerprint"], trusted[0]["fingerprint"]);
    assert_eq!(h.ok("hostkeys:list", json!([])).await, trusted, "kept unless the user removes it");
    assert!(!sshd.log().contains("Accepted"), "nothing was signed in to");

    /* "Remove" in that dialog forgets the old key; the next connection asks again. */
    h.answer(|kind, _| Some(if kind == "hostkey-changed" { json!({ "remove": true }) } else { json!(true) }));
    h.reconnect(&tab).await;
    for _ in 0..100 {
        if h.ok("hostkeys:list", json!([])).await == json!([]) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    h.forget();
    assert_eq!(h.reconnect(&tab).await.0, "connected");
    assert_eq!(h.asked(), ["hostkey"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn questions_wrong_passwords_and_remembering() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    let h = harness(&sshd, "b");
    let server = h.server(&sshd, json!({ "username": "" }), Value::Null).await;

    h.answer(|_, _| Some(Value::Null));
    let (tab, status, note) = h.connect(&server).await;
    assert_eq!((status.as_str(), note.as_str()), ("closed", "Connection cancelled"));
    assert_eq!(h.asked(), ["username"]);

    /* Host key refused. */
    let user = sshd.user.clone();
    let password = sshd.password.clone();
    h.forget();
    h.answer(move |kind, _| {
        Some(match kind {
            "username" => json!({ "value": user }),
            "password" => json!({ "value": "x" }),
            _ => json!(false),
        })
    });
    assert_eq!(h.reconnect(&tab).await, ("closed".into(), "Host key was not trusted".into()));

    /* A wrong password is asked again; the right one is remembered when asked to. */
    let user = sshd.user.clone();
    let mut tries = 0;
    h.forget();
    h.answer(move |kind, data| {
        Some(match kind {
            "username" => json!({ "value": user }),
            "hostkey" => json!(true),
            "password" => {
                tries += 1;
                assert_eq!(data["canRemember"], true);
                assert_eq!(data["failed"] == true, tries > 1);
                json!({ "value": if tries == 1 { "not it" } else { &password }, "remember": true })
            }
            _ => Value::Null,
        })
    });
    assert_eq!(h.reconnect(&tab).await.0, "connected");
    let list = h.ok("servers:list", json!([])).await;
    assert_eq!(list["servers"][0]["hasPassword"], true);
    let stored = std::fs::read_to_string(h.data.join("data/secrets.json")).unwrap();
    assert!(!stored.contains(&sshd.password), "never in plain text");

    /* Cancelling the second question. */
    let server = h.server(&sshd, json!({ "auth": "ask" }), Value::Null).await;
    h.forget();
    h.answer(|kind, data| {
        Some(match kind {
            "password" if data["failed"] != true => {
                assert_eq!(data["canRemember"], false);
                json!({ "value": "not it" })
            }
            _ => Value::Null,
        })
    });
    let (_, status, note) = h.connect(&server).await;
    assert_eq!((status.as_str(), note.as_str()), ("closed", "Authentication failed"));

    /* Closing a tab takes its question away. */
    h.forget();
    h.answer(|_, _| None);
    let tab = h.ok("session:open", json!([server])).await["tabId"].clone();
    h.ok("session:connect", json!([tab, 80, 24])).await;
    h.wait("the question", |s| (!s.questions.is_empty()).then_some(())).await;
    h.ok("session:close", json!([tab])).await;
    h.wait("it is taken back", |s| (!s.cancelled.is_empty()).then_some(())).await;
    assert_eq!(h.call("session:connect", json!([tab, 80, 24])).await.unwrap_err(), "This tab is closed");
}

#[tokio::test(flavor = "multi_thread")]
async fn keyboard_interactive() {
    need_sshd!();
    let sshd = Sshd::start(Options { keyboard_only: true, ..Default::default() });
    let h = harness(&sshd, "c");
    let server = h.server(&sshd, json!({}), json!({ "password": sshd.password })).await;
    let (_, status, note) = h.connect(&server).await;
    assert_eq!(status, "connected", "{note}");
    assert_eq!(h.asked(), ["hostkey"], "the one password question is answered from what is saved");

    let server = h.server(&sshd, json!({}), json!({ "password": "not it" })).await;
    h.forget();
    h.answer(|_, _| Some(Value::Null));
    let (_, status, note) = h.connect(&server).await;
    assert_eq!(status, "closed", "{note}");
    assert_eq!(h.asked().last().unwrap(), "password");
}

#[tokio::test(flavor = "multi_thread")]
async fn key_files() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    let h = harness(&sshd, "d");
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
        let path = sshd.client_key(name, kind, passphrase);
        let server = h.server(&sshd, json!({ "auth": "key", "keyPath": path }), Value::Null).await;
        h.forget();
        let mut tries = 0;
        h.answer(move |kind, data| {
            Some(match kind {
                "hostkey" => json!(true),
                "passphrase" => {
                    tries += 1;
                    assert_eq!(data["failed"] == true, tries > 1);
                    assert_eq!(data["keyName"], name);
                    json!({ "value": if tries == 1 { "wrong one" } else { passphrase }, "remember": true })
                }
                _ => Value::Null,
            })
        });
        let (tab, status, note) = h.connect(&server).await;
        if status != "connected" {
            failed.push(format!("{name}: {note}"));
        } else if !passphrase.is_empty() {
            h.forget();
            h.ok("session:close", json!([tab])).await;
            let (_, status, _) = h.connect(&server).await;
            assert_eq!((status.as_str(), h.asked().len()), ("connected", 0), "{name}: the remembered passphrase is used");
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
    assert!(!sshd.log().contains("ssh-rsa "), "RSA signs with SHA-2 only: {}", sshd.log());

    let stranger = sshd.keygen("stranger", &["-t", "ed25519"], "");
    let missing = sshd.dir.join("nothing");
    let text = sshd.dir.join("text");
    std::fs::write(&text, "not a key\n").unwrap();
    for (path, expected) in [
        (stranger, "The server rejected this key"),
        (missing, "Cannot read key file \"nothing\" (ENOENT)"),
        (text, "Cannot use this key file: "),
    ] {
        let server = h.server(&sshd, json!({ "auth": "key", "keyPath": path }), Value::Null).await;
        let (_, status, note) = h.connect(&server).await;
        assert_eq!(status, "error");
        assert!(note.starts_with(expected), "{note}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn old_algorithms_only_when_allowed() {
    need_sshd!();
    let cases = [
        vec!["KexAlgorithms diffie-hellman-group1-sha1", "Ciphers 3des-cbc", "MACs hmac-sha1"],
        vec!["KexAlgorithms diffie-hellman-group14-sha1", "Ciphers aes128-cbc", "MACs hmac-sha1"],
        vec!["KexAlgorithms diffie-hellman-group-exchange-sha1", "Ciphers aes256-cbc"],
        vec!["HostKeyAlgorithms ssh-rsa", "PubkeyAcceptedAlgorithms +ssh-rsa"],
    ];
    for extra in cases {
        let rsa = extra[0].starts_with("HostKey");
        let mut sshd = Sshd::start(Options::default());
        if rsa {
            sshd.keygen("host_rsa", &["-t", "rsa", "-b", "2048"], "");
        }
        sshd.serve(Options {
            host_key: if rsa { "host_rsa" } else { "host_ed25519" },
            extra: extra.iter().map(|e| e.to_string()).collect(),
            ..Default::default()
        });
        let h = harness(&sshd, "e");
        let secret = json!({ "password": sshd.password });
        let modern = h.server(&sshd, json!({}), secret.clone()).await;
        let (_, status, note) = h.connect(&modern).await;
        assert_eq!(status, "error", "{extra:?}");
        assert!(note.contains("try \"Allow old, weaker encryption\""), "{extra:?}: {note}");
        let old = h.server(&sshd, json!({ "legacyAlgorithms": true }), secret).await;
        let (tab, status, note) = h.connect(&old).await;
        assert_eq!(status, "connected", "{extra:?}: {note}\n{}", sshd.log());
        h.type_line(&tab, "echo old-$((1+1))");
        h.output(&tab, "old-2").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn start_folder_and_the_folder_of_the_shell() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    let folder = sshd.home.join("it's here");
    std::fs::create_dir(&folder).unwrap();
    sshd.own(&folder);
    let h = harness(&sshd, "f");
    let secret = json!({ "password": sshd.password });
    let server = h.server(&sshd, json!({ "startDir": "~/it's here", "startInTerminal": true }), secret.clone()).await;
    let (tab, status, _) = h.connect(&server).await;
    assert_eq!(status, "connected");
    h.output(&tab, "cd ~/").await;
    let folder = folder.to_str().unwrap();
    let mut found = Value::Null;
    for _ in 0..100 {
        found = h.ok("session:cwd", json!([tab])).await;
        if found["path"] == folder {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(found, json!({ "supported": true, "path": folder }));
    h.ok("session:cd", json!([tab, "/usr"])).await;
    for _ in 0..100 {
        found = h.ok("session:cwd", json!([tab])).await;
        if found["path"] == "/usr" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(found["path"], "/usr");
    assert!(h.call("session:cd", json!([tab, "/a\nrm"])).await.is_err());

    /* Whoever types first is left alone. */
    h.forget();
    let tab = h.ok("session:open", json!([server])).await["tabId"].as_str().unwrap().to_string();
    let before = h.statuses(&tab);
    h.ok("session:connect", json!([tab, 80, 24])).await;
    h.settled(&tab, before).await;
    h.send("session:input", json!([tab, "\u{1b}[?1;2c"]));
    h.send("session:input", json!([tab, " "]));
    tokio::time::sleep(Duration::from_millis(3500)).await;
    let seen = String::from_utf8_lossy(&h.seen.lock().unwrap().output[&tab]).into_owned();
    assert!(!seen.contains("cd ~/"), "{seen}");
}

#[tokio::test(flavor = "multi_thread")]
async fn output_is_held_back_until_acknowledged() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    let h = harness(&sshd, "g");
    let server = h.server(&sshd, json!({}), json!({ "password": sshd.password })).await;
    let (tab, ..) = h.connect(&server).await;
    h.seen.lock().unwrap().ack = false;
    h.type_line(&tab, "stty -echo; head -c 20000000 /dev/zero | tr '\\0' a; printf 'tail-%s\\n' end");
    tokio::time::sleep(Duration::from_secs(3)).await;
    let held = h.seen.lock().unwrap().output[&tab].len();
    assert!((1024 * 1024..1024 * 1024 + 256 * 1024).contains(&held), "{held}");
    let start = std::time::Instant::now();
    loop {
        h.send("session:ack", json!([tab, 1024 * 1024]));
        tokio::time::sleep(Duration::from_millis(2)).await;
        let seen = h.seen.lock().unwrap();
        let output = &seen.output[&tab];
        if output.windows(8).rev().take(4096).any(|w| w == b"tail-end") {
            assert!(output.len() > 20_000_000);
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(60), "{}", output.len());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn connection_test_and_folder_choice() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    for name in ["b10", "B2", "a"] {
        std::fs::create_dir(sshd.home.join(name)).unwrap();
    }
    std::fs::write(sshd.home.join("file"), "x").unwrap();
    std::os::unix::fs::symlink("a", sshd.home.join("to-a")).unwrap();
    sshd.own(&sshd.home);
    let h = harness(&sshd, "h");
    let input = |dir: &str| json!({ "host": "127.0.0.1", "port": sshd.port, "username": sshd.user, "auth": "password", "startDir": dir });
    let secret = json!({ "password": sshd.password });

    let result = h.ok("server:test", json!(["1", input(""), secret])).await;
    assert_eq!(result["ok"], true, "{result}");
    assert!(result["message"].as_str().unwrap().starts_with("Connected in "), "{result}");
    assert!(result["message"].as_str().unwrap().ends_with("Sign-in works."), "{result}");
    let result = h.ok("server:test", json!(["2", input("~/a"), secret])).await;
    assert!(result["message"].as_str().unwrap().ends_with("and the start folder exists."), "{result}");
    let result = h.ok("server:test", json!(["3", input("/no/such"), secret])).await;
    assert_eq!(result["message"], "Sign-in works, but the start folder cannot be opened: No such file or folder.");
    h.forget();
    let result = h.ok("server:test", json!(["4", input(""), { "password": "not it" }])).await;
    assert_eq!(result, json!({ "ok": false, "message": "The server rejected the password." }));
    assert!(h.asked().is_empty(), "a test says so instead of asking again");

    /* Nothing is saved but the trusted key. */
    assert_eq!(h.ok("servers:list", json!([])).await["servers"], json!([]));
    assert_eq!(h.ok("hostkeys:list", json!([])).await.as_array().unwrap().len(), 1);
    assert!(!h.data.join("data/secrets.json").exists());

    /* The saved password goes to the saved account only. */
    let id = h.server(&sshd, json!({}), secret.clone()).await;
    h.forget();
    h.answer(|_, _| Some(Value::Null));
    let mut same = input("");
    same["id"] = id.clone().into();
    assert_eq!(h.ok("server:test", json!(["5", same, null])).await["ok"], true);
    assert!(h.asked().is_empty());
    same["username"] = "somebody".into();
    let result = h.ok("server:test", json!(["6", same, null])).await;
    assert_eq!(result["cancelled"], true, "{result}");
    assert_eq!(h.asked(), ["password"]);

    /* One test at a time, and it can be stopped. */
    h.forget();
    h.answer(|_, _| None);
    let mut none = input("");
    none["auth"] = "ask".into();
    let app = h.app.clone();
    let running = tokio::spawn(async move { app.invoke("server:test".into(), vec!["7".into(), none, Value::Null]).await });
    h.wait("the question", |s| (!s.questions.is_empty()).then_some(())).await;
    assert_eq!(h.call("server:test", json!(["8", input(""), secret])).await.unwrap_err(), "A connection test is already running");
    h.ok("server:test-cancel", json!(["7"])).await;
    assert_eq!(running.await.unwrap().unwrap(), json!({ "ok": false, "cancelled": true, "message": "Test stopped." }));

    h.answer(|_, _| Some(Value::Null));
    let home = sshd.home.to_str().unwrap();
    let list = h.ok("browse:open", json!(["9", input(""), secret, ""])).await;
    assert_eq!(list, json!({ "path": home, "home": home, "folders": ["a", "B2", "b10", "to-a"], "more": 0 }));
    let list = h.ok("browse:list", json!(["9", format!("{home}/a")])).await;
    assert_eq!(list["folders"], json!([]));
    h.ok("browse:close", json!(["9"])).await;
    assert!(h.call("browse:list", json!(["9", home])).await.is_err());
    let list = h.ok("browse:open", json!(["10", input(""), secret, "/no/such"])).await;
    assert_eq!((list["missing"].as_bool(), list["path"].as_str()), (Some(true), Some(home)));
}

#[tokio::test(flavor = "multi_thread")]
async fn local_terminal_runs_is_busy_and_is_ended() {
    let data = std::env::temp_dir().join(format!("dnext-local-{}", std::process::id()));
    let h = Harness::new(data.clone());
    let shells = h.ok("local:shells", json!([])).await;
    let shell = shells["default"].clone();
    assert!(!shell.is_null(), "{shells}");
    let opened = h.ok("session:open-local", json!([null])).await;
    assert_eq!(opened["shell"]["id"], shell);
    assert_eq!(opened["server"]["kind"], "local");
    let tab = opened["tabId"].as_str().unwrap().to_string();
    assert_eq!(h.reconnect(&tab).await.0, "connected");
    h.type_line(&tab, "echo local-$((6*7)); pwd");
    h.output(&tab, "local-42").await;
    h.type_line(&tab, "cd /usr && echo moved-$((1+1))");
    h.output(&tab, "moved-2").await;
    assert_eq!(h.ok("session:cwd", json!([tab])).await, json!({ "supported": true, "path": "/usr" }));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(h.ok("session:busy", json!([tab])).await, false);
    h.type_line(&tab, "sleep 4711");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(h.ok("session:busy", json!([tab])).await, true);
    assert!(h.app.quit_question().await.unwrap().contains("Programs are still running"));
    let sleeping = || std::process::Command::new("pgrep").args(["-f", "^sleep 4711$"]).output().unwrap().status.success();
    assert!(sleeping());
    h.ok("session:close", json!([tab])).await;
    assert!(!sleeping(), "what ran in the terminal ends with it");
    assert!(h.app.quit_question().await.is_none());

    let opened = h.ok("session:open-local", json!([shell])).await;
    let tab = opened["tabId"].as_str().unwrap().to_string();
    h.reconnect(&tab).await;
    let before = h.statuses(&tab);
    h.type_line(&tab, "exit 4");
    assert_eq!(h.settled(&tab, before).await, ("closed".into(), "Process ended (exit 4)".into()));
    let _ = std::fs::remove_dir_all(data);
}

#[tokio::test(flavor = "multi_thread")]
async fn file_panel_lists_and_keeps_bookmarks() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    std::fs::create_dir(sshd.home.join("docs")).unwrap();
    std::fs::write(sshd.home.join("docs/note"), "hello").unwrap();
    std::os::unix::fs::symlink("docs", sshd.home.join("to-docs")).unwrap();
    std::os::unix::fs::symlink("nowhere", sshd.home.join("dangling")).unwrap();
    sshd.own(&sshd.home);
    let h = harness(&sshd, "p");
    let home = sshd.home.to_str().unwrap();
    let id = h.server(&sshd, json!({ "startDir": "~/docs" }), json!({ "password": sshd.password })).await;
    let (tab, status, _) = h.connect(&id).await;
    assert_eq!(status, "connected");

    /* Null is the start folder. */
    let list = h.ok("files:list", json!([tab, null])).await;
    assert_eq!(list["path"], format!("{home}/docs"));
    assert_eq!(list["entries"][0]["name"], "note");
    assert_eq!((list["entries"][0]["type"].as_str(), list["entries"][0]["size"].as_u64()), (Some("file"), Some(5)));

    let list = h.ok("files:list", json!([tab, home, { "links": true }])).await;
    let entry = |name: &str| list["entries"].as_array().unwrap().iter().find(|e| e["name"] == name).unwrap().clone();
    assert_eq!((entry("to-docs")["targetDir"].as_bool(), entry("to-docs")["link"].as_str()), (Some(true), Some("docs")));
    assert_eq!(entry("dangling")["broken"], true);
    assert_eq!(list["links"], true);
    assert_eq!(h.call("files:list", json!([tab, "/no/such"])).await.unwrap_err(), "No such file or folder");
    assert_eq!(h.call("files:list", json!([tab, format!("{home}/docs/note")])).await.unwrap_err(), "Not a folder");

    /* The newest folder first; bookmarks only by full path. */
    h.ok("bookmarks:add", json!([tab, home])).await;
    assert_eq!(h.ok("bookmarks:get", json!([tab])).await, json!({ "bookmarks": [home], "recent": [home, format!("{home}/docs")] }));
    assert_eq!(h.call("bookmarks:add", json!([tab, "docs"])).await.unwrap_err(), "Invalid folder");
    h.ok("bookmarks:remove", json!([tab, home])).await;
    assert_eq!(h.ok("bookmarks:get", json!([tab])).await["bookmarks"], json!([]));

    /* A missing start folder gives the home folder. */
    let other = h.server(&sshd, json!({ "name": "other", "startDir": "/no/such" }), json!({ "password": sshd.password })).await;
    let (second, _, _) = h.connect(&other).await;
    assert_eq!(h.ok("files:list", json!([second, null])).await["path"], home);

    h.ok("session:close", json!([second])).await;
    assert_eq!(h.call("files:list", json!([second, null])).await.unwrap_err(), "This tab is closed");
}

#[tokio::test]
async fn the_one_web_page_the_program_opens() {
    let data = std::env::temp_dir().join(format!("dnext-web-{}", std::process::id()));
    let h = Harness::new(data.clone());
    /* Whatever the webpage passes, the address is the program's own. */
    h.ok("about:changelog", json!(["https://example.test/"])).await;
    assert_eq!(*h.host.revealed.lock().unwrap(), [std::path::PathBuf::from(dermaga_next_core::api::CHANGELOG_URL)]);
    assert_eq!(h.ok("app:info", json!([])).await["can"], json!(["changelog", "system", "notices", "copy-servers"]));
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn a_tab_that_never_connected_is_no_session_to_ask_about() {
    let data = std::env::temp_dir().join(format!("dnext-waiting-{}", std::process::id()));
    let h = Harness::new(data.clone());
    let server = json!({ "name": "web-01", "host": "example.test", "username": "sam", "auth": "password" });
    h.ok("server:save", json!([server])).await;
    let id = h.ok("servers:list", json!([])).await["servers"][0]["id"].clone();
    h.ok("session:open", json!([id])).await;
    h.ok("session:open-local", json!([null])).await;
    assert_eq!(h.app.quit_question().await, None);
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn the_system_of_a_server_is_said_after_connecting() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    let h = harness(&sshd, "sys");
    let server = h.server(&sshd, json!({}), json!({ "password": sshd.password })).await;
    let (tab, status, _) = h.connect(&server).await;
    assert_eq!(status, "connected");
    /* File access asked for at the same moment is not disturbed. */
    h.ok("files:list", json!([tab, null])).await;
    let said = h.wait("the system", |s| s.events.iter().find(|(c, _)| c == "session:system").map(|(_, a)| a[0].clone())).await;
    assert_eq!(
        (said["tabId"].as_str(), said["serverId"].as_str(), said["kind"].as_str()),
        (Some(&*tab), Some(&*server), Some("linux")),
        "{said}"
    );
    assert!(said["name"].as_str().is_some_and(|n| !n.is_empty() && n.len() <= 40), "{said}");
    h.type_line(&tab, "echo still-$((1+1))");
    h.output(&tab, "still-2").await;
}

/* A login shell that never answers the question about the system; everything else is bash. */
#[tokio::test]
async fn file_access_does_not_wait_for_a_server_that_hangs_on_the_system_question() {
    need_sshd!();
    let sshd = Sshd::start(Options::default());
    let shell = sshd.dir.join("slow-shell");
    std::fs::write(&shell, "#!/bin/bash\ncase \"$*\" in *uname*) sleep 30; exit;; esac\nexec /bin/bash \"$@\"\n").unwrap();
    run("chmod", &["755", shell.to_str().unwrap()]);
    run("usermod", &["-s", shell.to_str().unwrap(), &sshd.user]);
    let h = harness(&sshd, "slow");
    let server = h.server(&sshd, json!({}), json!({ "password": sshd.password })).await;
    let (tab, status, _) = h.connect(&server).await;
    assert_eq!(status, "connected");
    let asked = std::time::Instant::now();
    h.ok("files:list", json!([tab, null])).await;
    assert!(asked.elapsed() < std::time::Duration::from_secs(3), "{:?}", asked.elapsed());
    /* Also while the question hangs. */
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let (second, _, _) = h.connect(&server).await;
    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
    let asked = std::time::Instant::now();
    h.ok("files:list", json!([second, null])).await;
    assert!(asked.elapsed() < std::time::Duration::from_secs(3), "{:?}", asked.elapsed());
    assert!(!h.seen.lock().unwrap().events.iter().any(|(c, _)| c == "session:system"));
}
