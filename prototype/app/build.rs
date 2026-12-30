// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
use std::path::Path;

/// Copies what the page needs from npm and from the Electron app into ui/vendor.
fn vendor() {
    let out = Path::new("../ui/vendor");
    std::fs::create_dir_all(out).expect("ui/vendor");
    let copy = |from: &str, to: &str| {
        println!("cargo:rerun-if-changed={from}");
        std::fs::copy(from, out.join(to)).unwrap_or_else(|e| panic!("{from}: {e} (run \"npm ci\" in prototype/)"));
    };
    let modules = "../node_modules/@xterm";
    copy(&format!("{modules}/xterm/lib/xterm.js"), "xterm.js");
    copy(&format!("{modules}/xterm/css/xterm.css"), "xterm.css");
    copy(&format!("{modules}/xterm/LICENSE"), "xterm.LICENSE.txt");
    copy(&format!("{modules}/addon-fit/lib/addon-fit.js"), "addon-fit.js");
    copy(&format!("{modules}/addon-fit/LICENSE"), "addon-fit.LICENSE.txt");
    /* The same colours, sizes and icons as the Electron app. */
    copy("../../src/renderer/styles.css", "dermaga.css");
    copy("../../src/renderer/icons.js", "icons.js");
}

const COMMANDS: &[&str] = &[
    "init",
    "pick_key",
    "ssh_open",
    "local_open",
    "term_write",
    "term_resize",
    "term_ack",
    "term_close",
    "answer",
    "fs_list",
    "download",
    "upload",
    "transfer_cancel",
    "usable",
    "report",
];

fn main() {
    vendor();
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("tauri build");
}
