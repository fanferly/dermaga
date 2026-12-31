// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The window. What the page asks for is answered by `dermaga_next_core::api`.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host;

use dermaga_next_core::api::{App, Config, Event};
use dermaga_next_core::report::{now_ms, process_created};
use dermaga_next_core::{oldimport, secrets};
use serde_json::Value;
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// The page starts (or starts again) to listen.
#[tauri::command]
fn subscribe(app: tauri::State<'_, Arc<App>>, sink: Channel<InvokeResponseBody>) {
    app.subscribe(Arc::new(move |event| {
        let body = match event {
            Event::Json { channel, args } => InvokeResponseBody::Json(serde_json::json!({ "c": channel, "a": args }).to_string()),
            Event::Data { tab, bytes } => {
                /* The length of the tab id, the id, the bytes; read by bridge.js. */
                let mut framed = Vec::with_capacity(1 + tab.len() + bytes.len());
                framed.push(tab.len() as u8);
                framed.extend_from_slice(tab.as_bytes());
                framed.extend_from_slice(&bytes);
                InvokeResponseBody::Raw(framed)
            }
        };
        let _ = sink.send(body);
    }));
}

#[tauri::command]
async fn ipc(app: tauri::State<'_, Arc<App>>, channel: String, args: Vec<Value>) -> Result<Value, String> {
    let app = app.inner().clone();
    app.invoke(channel, args).await
}

/* Not async: these run in the order the page sends them. */
#[tauri::command]
fn ipc_send(app: tauri::State<'_, Arc<App>>, channel: String, args: Vec<Value>) {
    app.send(&channel, &args);
}

fn show_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() {
    let marks = Arc::new(host::Marks::default());
    marks.set("main", now_ms());
    if let Some(created) = process_created() {
        marks.set("process", created);
    }
    /* A DLL planted beside the program (the pseudo-terminal crate would load "conpty.dll"
     * from there) is not picked up. */
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::LibraryLoader::{SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_SYSTEM32};
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
    }

    tauri::Builder::default()
        /* First, so that a second start only brings the window to the front. */
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_window(app)))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![subscribe, ipc, ipc_send])
        .setup(move |app| {
            marks.set("ready", now_ms());
            let name = app.package_info().name.clone();
            let loaded = marks.clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title(&name)
                .inner_size(1280.0, 800.0)
                .min_inner_size(900.0, 560.0)
                .background_color(tauri::window::Color(0x0e, 0x0f, 0x12, 0xff))
                /* Dragging in the server list is the page's own; Windows needs this for it. */
                .disable_drag_drop_handler()
                /* The window shows this program's own page and nothing else. */
                .on_navigation(|url| url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost"))
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .on_page_load(move |_, payload| {
                    if payload.event() == PageLoadEvent::Finished {
                        loaded.set("loaded", now_ms());
                    }
                })
                .build()?;
            marks.set("created", now_ms());
            marks.set("shown", now_ms());

            let data = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data)?;
            /* One program per data folder, also when the message to the first one fails. */
            let lock = std::fs::OpenOptions::new().write(true).create(true).truncate(false).open(data.join("lock"))?;
            if lock.try_lock().is_err() {
                std::process::exit(0);
            }
            app.manage(lock);
            let core = App::new(Config {
                data_dir: data,
                old_dir: app.path().config_dir().ok().map(|d| d.join("Dermaga")),
                name,
                version: app.package_info().version.to_string(),
                cipher: secrets::system(),
                unprotect: oldimport::system_unprotect(),
                host: Arc::new(host::Window::new(window, marks.clone())),
            })?;
            app.manage(core);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the program could not start");
}
