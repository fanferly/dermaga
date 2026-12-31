// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Experiment: what the pseudo console writes while it is resized. Temporary.

#[cfg(windows)]
fn main() {
    use base64::Engine;
    use dermaga_next_core::conpty::spawn;
    use dermaga_next_core::shells;
    use serde_json::{json, Value};
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    let out = std::path::PathBuf::from(std::env::args().nth(1).expect("a folder"));
    std::fs::create_dir_all(&out).unwrap();
    let home = std::path::PathBuf::from(std::env::var_os("USERPROFILE").unwrap());
    let env = shells::environment(std::env::vars_os());
    for shell in shells::find().iter().filter(|s| s.id != "pwsh") {
        /* lag: the terminal follows the bar at once, the console only every 120 ms, as the app does. */
        for (flags, lag) in [(0u32, false), (0, true), (2, false), (2, true), (7, false), (7, true)] {
            let started = spawn(&shell.file, &shell.args, &home, &env, 84, 37, flags).unwrap();
            let events: Arc<Mutex<(Vec<Value>, Instant)>> = Arc::new(Mutex::new((Vec::new(), Instant::now())));
            let mut output = started.output;
            let log = events.clone();
            let input = Arc::new(Mutex::new(started.input));
            let answer = input.clone();
            let reader = std::thread::spawn(move || {
                let mut buffer = [0; 16 * 1024];
                while let Ok(n) = output.read(&mut buffer) {
                    if n == 0 {
                        break;
                    }
                    /* A console that asks where the cursor is waits for the answer. */
                    if buffer[..n].windows(4).any(|w| w == b"\x1b[6n") {
                        answer.lock().unwrap().write_all(b"\x1b[1;1R").unwrap();
                    }
                    let mut log = log.lock().unwrap();
                    log.0.push(json!({ "o": base64::engine::general_purpose::STANDARD.encode(&buffer[..n]) }));
                    log.1 = Instant::now();
                }
            });
            let settle = |quiet: u64| loop {
                std::thread::sleep(Duration::from_millis(100));
                if events.lock().unwrap().1.elapsed() > Duration::from_millis(quiet) {
                    break;
                }
            };
            let console = started.console;
            let text = |from: usize| {
                let events = events.lock().unwrap();
                let bytes: Vec<u8> = events.0[from..]
                    .iter()
                    .filter_map(|e| e["o"].as_str())
                    .flat_map(|o| base64::engine::general_purpose::STANDARD.decode(o).unwrap())
                    .collect();
                String::from_utf8_lossy(&bytes).into_owned()
            };
            let enter = |line: &str, needle: &str| {
                let from = events.lock().unwrap().0.len();
                input.lock().unwrap().write_all(format!("{line}\r").as_bytes()).unwrap();
                let began = Instant::now();
                while !text(from).contains(needle) && began.elapsed() < Duration::from_secs(60) {
                    std::thread::sleep(Duration::from_millis(100));
                }
                settle(2000);
            };
            let note = |v: Value| events.lock().unwrap().0.push(v);
            let resize = |cols: u16, rows: u16| {
                note(json!({ "x": [cols, rows] }));
                note(json!({ "p": [cols, rows] }));
                console.resize(cols, rows).unwrap();
                std::thread::sleep(Duration::from_millis(1500));
            };
            /* A drag of the bar: one step every 16 ms. */
            let drag = |steps: &[u16], rows: u16| {
                let mut sent = Instant::now() - Duration::from_secs(1);
                for (i, &cols) in steps.iter().enumerate() {
                    note(json!({ "x": [cols, rows] }));
                    if !lag || i == 0 || sent.elapsed() > Duration::from_millis(120) {
                        note(json!({ "p": [cols, rows] }));
                        console.resize(cols, rows).unwrap();
                        sent = Instant::now();
                    }
                    std::thread::sleep(Duration::from_millis(16));
                }
                std::thread::sleep(Duration::from_millis(120));
                let last = steps[steps.len() - 1];
                note(json!({ "p": [last, rows] }));
                console.resize(last, rows).unwrap();
                std::thread::sleep(Duration::from_millis(1500));
            };
            let cmd = shell.id == "cmd";
            let after = |tag: &str| {
                if cmd {
                    format!("for /L %i in (1,1,5) do @echo {tag}-%i the quick brown fox")
                } else {
                    format!("1..5 | ForEach-Object {{ \"{tag}-$_ the quick brown fox\" }}")
                }
            };
            let size = if cmd { "mode con" } else { "\"size=$([Console]::WindowWidth)x$([Console]::WindowHeight)\"" };
            settle(3000);
            enter(if cmd { "for /L %i in (1,1,200) do @echo line-%i" } else { "1..200 | ForEach-Object { \"line-$_\" }" }, "line-200");
            resize(48, 24);
            resize(84, 37);
            note(json!({ "m": "window" }));
            enter(&after("window"), "window-5 the");
            enter(size, if cmd { "CON" } else { "size=" });
            resize(40, 36);
            drag(&[38, 36, 34, 32, 30, 28, 26, 24, 22, 21], 36);
            drag(&[23, 25, 27, 29, 31, 33, 35, 37, 39, 40], 36);
            note(json!({ "m": "split" }));
            enter(&after("split"), "split-5 the");
            enter(size, if cmd { "CON" } else { "size=" });
            let all = Value::from(events.lock().unwrap().0.clone());
            let mode = if lag { "lag" } else { "sync" };
            std::fs::write(out.join(format!("{}-{flags}-{mode}.json", shell.id)), all.to_string()).unwrap();
            enter("exit", "exit");
            let code = started.process.wait().unwrap();
            drop(console);
            reader.join().unwrap();
            println!("{} flags {flags} {mode}: exit {code}", shell.id);
        }
    }
}

#[cfg(not(windows))]
fn main() {}
