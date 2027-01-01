// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! Files dragged from Explorer onto the page. The page can hand over the `File` objects of a
//! real drop, and nothing else; their paths are read here, from WebView2 itself, so that the
//! page can never name a file of this computer.

use dermaga_next_core::api::App;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs, ICoreWebView2WebMessageReceivedEventArgs2,
};
use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};
use windows_core::{Interface, PWSTR};

/* What the page said, and the files that came with it. Other messages are not ours. */
fn read(args: &ICoreWebView2WebMessageReceivedEventArgs) -> windows_core::Result<Option<(Value, Vec<PathBuf>)>> {
    // SAFETY: COM calls on the thread of the webview; every returned string is taken over.
    unsafe {
        let mut source = PWSTR::null();
        args.Source(&mut source)?;
        let source = take_pwstr(source);
        if !source.starts_with("http://tauri.localhost/") {
            return Ok(None);
        }
        let mut message = PWSTR::null();
        args.WebMessageAsJson(&mut message)?;
        let Ok(message) = serde_json::from_str::<Value>(&take_pwstr(message)) else { return Ok(None) };
        let request = message["dermagaDrop"].clone();
        if !request.is_object() {
            return Ok(None);
        }
        let objects = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>()?.AdditionalObjects()?;
        let mut count = 0;
        objects.Count(&mut count)?;
        let mut paths = Vec::new();
        for i in 0..count.min(20_000) {
            let file = objects.GetValueAtIndex(i)?.cast::<ICoreWebView2File>()?;
            let mut path = PWSTR::null();
            file.Path(&mut path)?;
            let path = PathBuf::from(take_pwstr(path));
            /* A file made by the page itself has no path. */
            if path.is_absolute() {
                paths.push(path);
            }
        }
        Ok(Some((request, paths)))
    }
}

pub fn listen(window: &WebviewWindow, app: Arc<App>) -> tauri::Result<()> {
    window.with_webview(move |webview| {
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            match args.as_ref().map(read) {
                Some(Ok(Some((request, paths)))) => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move { app.dropped(request, paths).await });
                }
                /* Only what Windows said went wrong: no path and nothing of the message. */
                Some(Err(e)) => eprintln!("A drop could not be read: {e}"),
                _ => {}
            }
            Ok(())
        }));
        let mut token = 0;
        // SAFETY: on the thread of the webview; the handler lives as long as the webview.
        let added = unsafe { webview.controller().CoreWebView2().and_then(|view| view.add_WebMessageReceived(&handler, &mut token)) };
        if let Err(e) = added {
            eprintln!("Files dropped from outside will not be seen: {e}");
        }
    })
}
