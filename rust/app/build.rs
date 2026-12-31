// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Puts the page together in ../ui-dist: the renderer of the Electron app as it is, the
//! bridge in front of its scripts, xterm from npm and the icon. Nothing there is committed.
use std::fs;
use std::path::Path;

const RENDERER: &str = "../../src/renderer";
const MODULES: &str = "../node_modules/";

fn copy(from: &Path, to: &Path) {
    println!("cargo:rerun-if-changed={}", from.display());
    fs::create_dir_all(to.parent().expect("a folder")).expect("ui-dist");
    fs::copy(from, to).unwrap_or_else(|e| panic!("{}: {e} (run \"npm ci\" in rust/)", from.display()));
}

fn page() {
    let out = Path::new("../ui-dist");
    let _ = fs::remove_dir_all(out);
    fs::create_dir_all(out).expect("ui-dist");
    println!("cargo:rerun-if-changed={RENDERER}");
    for entry in fs::read_dir(RENDERER).expect("src/renderer") {
        let entry = entry.expect("src/renderer");
        assert!(entry.file_type().is_ok_and(|t| t.is_file()), "src/renderer has a folder; teach build.rs about it");
        copy(&entry.path(), &out.join(entry.file_name()));
    }
    copy(Path::new("../bridge.js"), &out.join("bridge.js"));
    copy(Path::new("../whatsnew.js"), &out.join("whatsnew.js"));
    copy(Path::new("../../assets/icon.png"), &out.join("assets/icon.png"));

    /* The one place where the program's name is written. */
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let conf: serde_json::Value = serde_json::from_str(&fs::read_to_string("tauri.conf.json").expect("tauri.conf.json")).expect("JSON");
    let name = conf["productName"].as_str().expect("productName");
    let brand = fs::read_to_string(Path::new(RENDERER).join("brand.js")).expect("brand.js");
    let renamed = brand.replace("name: 'Dermaga'", &format!("name: '{name}'"));
    assert_ne!(brand, renamed, "brand.js has changed");
    fs::write(out.join("brand.js"), renamed).expect("brand.js");

    let index = fs::read_to_string(out.join("index.html")).expect("index.html");
    let mut bridged = false;
    let mut lines = Vec::new();
    for line in index.lines() {
        /* The content rules are those of tauri.conf.json, which allow its messages. */
        if line.contains("http-equiv=\"Content-Security-Policy\"") {
            continue;
        }
        let mut line = line.to_string();
        if let Some(at) = line.find("../../node_modules/") {
            let path = line[at + "../../node_modules/".len()..].split('"').next().expect("a path").to_string();
            let file = path.rsplit('/').next().expect("a name");
            let package: Vec<&str> = path.split('/').take(2).collect();
            let short = package[1];
            copy(&Path::new(MODULES).join(&path), &out.join("vendor").join(file));
            copy(&Path::new(MODULES).join(package.join("/")).join("LICENSE"), &out.join("licenses").join(format!("{short}.txt")));
            line = line.replace(&format!("../../node_modules/{path}"), &format!("vendor/{file}"));
        }
        line = line.replace("../../assets/", "assets/");
        if !bridged && line.contains("<script") {
            lines.push("  <script src=\"bridge.js\"></script>".to_string());
            bridged = true;
        }
        lines.push(line);
    }
    assert!(bridged, "index.html has no script");
    fs::write(out.join("index.html"), lines.join("\n") + "\n").expect("index.html");
}

fn main() {
    page();
    let commands = tauri_build::AppManifest::new().commands(&["subscribe", "ipc", "ipc_send"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands)).expect("tauri build");
}
