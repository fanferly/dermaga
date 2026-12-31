// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! What needs the window or the desktop: file dialogs, the clipboard and the start times.

use dermaga_next_core::api::{Dialog, Host};
use dermaga_next_core::report::{now_ms, report, Facts};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
pub struct Marks(Mutex<BTreeMap<&'static str, u64>>);

impl Marks {
    /// The first time counts.
    pub fn set(&self, name: &'static str, at: u64) {
        self.0.lock().unwrap().entry(name).or_insert(at);
    }

    pub fn all(&self) -> BTreeMap<&'static str, u64> {
        self.0.lock().unwrap().clone()
    }
}

pub struct Window {
    window: WebviewWindow,
    marks: Arc<Marks>,
    /* Kept: on X11 the copied text lives in this program. */
    clipboard: Mutex<Option<arboard::Clipboard>>,
}

impl Window {
    pub fn new(window: WebviewWindow, marks: Arc<Marks>) -> Self {
        Window { window, marks, clipboard: Default::default() }
    }

    fn clipboard<T>(&self, work: impl FnOnce(&mut arboard::Clipboard) -> Option<T>) -> Option<T> {
        let mut slot = self.clipboard.lock().unwrap();
        if slot.is_none() {
            *slot = arboard::Clipboard::new().ok();
        }
        slot.as_mut().and_then(work)
    }

    fn picker(&self, dialog: Dialog) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
        let mut builder = self.window.dialog().file().set_parent(&self.window).set_title(dialog.title);
        for (name, extensions) in &dialog.filters {
            builder = builder.add_filter(*name, extensions);
        }
        if let Some(path) = dialog.default_path {
            if let Some(folder) = path.parent().filter(|p| p.is_dir()) {
                builder = builder.set_directory(folder);
            }
            if let Some(name) = path.file_name() {
                builder = builder.set_file_name(name.to_string_lossy());
            }
        }
        builder
    }
}

impl Host for Window {
    fn open_file(&self, dialog: Dialog) -> Option<PathBuf> {
        self.picker(dialog).blocking_pick_file()?.into_path().ok()
    }

    fn save_file(&self, dialog: Dialog) -> Option<PathBuf> {
        self.picker(dialog).blocking_save_file()?.into_path().ok()
    }

    fn clipboard_read(&self) -> String {
        self.clipboard(|c| c.get_text().ok()).unwrap_or_default()
    }

    fn clipboard_write(&self, text: &str) {
        self.clipboard(|c| c.set_text(text).ok());
    }

    fn home_dir(&self) -> PathBuf {
        self.window.path().home_dir().unwrap_or_default()
    }

    fn documents_dir(&self) -> PathBuf {
        self.window.path().document_dir().unwrap_or_else(|_| self.home_dir())
    }

    fn startup_info(&self) -> Value {
        let info = self.window.package_info();
        let exe = std::env::current_exe().unwrap_or_default();
        let real = |p: PathBuf| p.canonicalize().unwrap_or(p);
        let report = report(&Facts {
            app: &info.name,
            version: &info.version.to_string(),
            webview: tauri::webview_version().unwrap_or_else(|_| "unknown".into()),
            marks: &self.marks.all(),
            exe: &real(exe),
            temp: &real(std::env::temp_dir()),
            downloads: self.window.path().download_dir().ok().map(real).as_deref(),
        });
        json!({ "rows": report.rows, "text": report.text })
    }

    fn usable(&self) {
        self.marks.set("usable", now_ms());
    }
}
