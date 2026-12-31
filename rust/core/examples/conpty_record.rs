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
        for flags in [0u32, 2, 4, 6] {
            let started = spawn(&shell.file, &shell.args, &home, &env, 124, 48, flags).unwrap();
            let events: Arc<Mutex<(Vec<Value>, Instant)>> = Arc::new(Mutex::new((Vec::new(), Instant::now())));
            let mut output = started.output;
            let log = events.clone();
            let reader = std::thread::spawn(move || {
                let mut buffer = [0; 16 * 1024];
                while let Ok(n) = output.read(&mut buffer) {
                    if n == 0 {
                        break;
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
            let mut input = started.input;
            let console = started.console;
            let mut enter = |line: &str| {
                input.write_all(format!("{line}\r").as_bytes()).unwrap();
                settle(2000);
            };
            let resize = |cols: u16, rows: u16, wait: u64| {
                events.lock().unwrap().0.push(json!({ "r": [cols, rows] }));
                console.resize(cols, rows).unwrap();
                std::thread::sleep(Duration::from_millis(wait));
            };
            let cmd = shell.id == "cmd";
            let after = |tag: &str| {
                if cmd {
                    format!("for /L %i in (1,1,5) do @echo {tag}-%i the quick brown fox")
                } else {
                    format!("1..5 | ForEach-Object {{ \"{tag}-$_ the quick brown fox\" }}")
                }
            };
            settle(3000);
            enter(if cmd { "for /L %i in (1,1,200) do @echo line-%i" } else { "1..200 | ForEach-Object { \"line-$_\" }" });
            resize(84, 37, 1500);
            resize(124, 48, 1500);
            events.lock().unwrap().0.push(json!({ "m": "window" }));
            enter(&after("window"));
            enter(if cmd { "mode con" } else { "\"size=$([Console]::WindowWidth)x$([Console]::WindowHeight)\"" });
            resize(61, 47, 1500);
            for cols in [55, 48, 40] {
                resize(cols, 47, 130);
            }
            settle(1500);
            for cols in [47, 55, 61] {
                resize(cols, 47, 130);
            }
            settle(1500);
            events.lock().unwrap().0.push(json!({ "m": "split" }));
            enter(&after("split"));
            let all = Value::from(events.lock().unwrap().0.clone());
            std::fs::write(out.join(format!("{}-{flags}.json", shell.id)), all.to_string()).unwrap();
            enter("exit");
            let code = started.process.wait().unwrap();
            drop(console);
            reader.join().unwrap();
            println!("{} flags {flags}: exit {code}", shell.id);
        }
    }
}

#[cfg(not(windows))]
fn main() {}
