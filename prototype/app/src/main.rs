// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The window and the commands it may call. Everything from the page is checked here or in
//! the core; the page never passes a local path except the key file it was given.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use dermaga_proto_core::report::{now_ms, process_created};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Default)]
pub struct Marks(Mutex<BTreeMap<&'static str, u64>>);

impl Marks {
    pub fn set(&self, name: &'static str) {
        self.0.lock().unwrap().entry(name).or_insert_with(now_ms);
    }
    pub fn all(&self) -> BTreeMap<&'static str, u64> {
        self.0.lock().unwrap().clone()
    }
}

/// `--report-file=<path>`: write the report there once the window is usable (for measuring).
pub struct ReportFile(pub Mutex<Option<PathBuf>>);

fn main() {
    let marks = Marks::default();
    marks.set("main");
    if let Some(created) = process_created() {
        marks.0.lock().unwrap().insert("process", created);
    }
    /* A DLL planted beside the program (the pseudo-terminal crate would load "conpty.dll"
     * from there) is not picked up. */
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::LibraryLoader::{SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_SYSTEM32};
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
    }
    let report_file = std::env::args().find_map(|a| a.strip_prefix("--report-file=").map(PathBuf::from));

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(marks)
        .manage(ReportFile(Mutex::new(report_file)))
        .invoke_handler(tauri::generate_handler![
            commands::init,
            commands::pick_key,
            commands::ssh_open,
            commands::local_open,
            commands::term_write,
            commands::term_resize,
            commands::term_ack,
            commands::term_close,
            commands::answer,
            commands::fs_list,
            commands::download,
            commands::upload,
            commands::transfer_cancel,
            commands::usable,
            commands::report,
        ])
        .setup(|app| {
            app.state::<Marks>().set("ready");
            let data = app.path().app_data_dir()?;
            app.manage(commands::State::new(data));
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Dermaga Prototype")
                .inner_size(1280.0, 800.0)
                .min_inner_size(900.0, 560.0)
                .background_color(tauri::window::Color(0x0e, 0x0f, 0x12, 0xff))
                .visible(false)
                /* The window shows this program's own page and nothing else. */
                .on_navigation(|url| url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost"))
                .on_page_load(|window, payload| {
                    if payload.event() == PageLoadEvent::Finished {
                        window.state::<Marks>().set("loaded");
                    }
                })
                .build()?;
            app.state::<Marks>().set("created");
            window.show()?;
            app.state::<Marks>().set("shown");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.try_state::<commands::State>() {
                    state.close_all();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("the program could not start");
}
