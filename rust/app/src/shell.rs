// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! The Recycle Bin (or Trash), "show in folder" and notifications.

#[cfg(target_os = "linux")]
use std::path::Path;

type Result<T> = std::result::Result<T, String>;
/// What a click on a notification does.
pub type Clicked = Box<dyn Fn() + Send + 'static>;

#[cfg(target_os = "linux")]
pub fn trash(path: &Path) -> Result<()> {
    trash::delete(path).map_err(|e| format!("Could not move it to the Trash ({e})"))
}

#[cfg(target_os = "linux")]
pub fn reveal(path: &Path) -> Result<()> {
    use std::process::{Command, Stdio};
    let quiet = |c: &mut Command| c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    let env = dermaga_next_core::shells::environment(std::env::vars_os());
    let url = tauri::Url::from_file_path(path).map_err(|()| "Invalid argument")?;
    /* The file manager selects the entry; a comma would split the list of dbus-send. */
    let shown = quiet(
        Command::new("dbus-send")
            .args(["--session", "--print-reply", "--dest=org.freedesktop.FileManager1", "/org/freedesktop/FileManager1"])
            .arg("org.freedesktop.FileManager1.ShowItems")
            .arg(format!("array:string:{}", url.as_str().replace(',', "%2C")))
            .arg("string:")
            .env_clear()
            .envs(env.clone()),
    );
    if shown.is_ok_and(|s| s.success()) {
        return Ok(());
    }
    /* Only ever a folder: a file would be opened. */
    let folder = path.parent().filter(|p| p.is_dir()).ok_or("The folder is no longer there.")?;
    match Command::new("xdg-open").arg(folder).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::null()).spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            Ok(())
        }
        Err(e) => Err(format!("Could not open the file manager ({})", e.kind())),
    }
}

#[cfg(target_os = "linux")]
pub fn open_url(url: &str) -> Result<()> {
    use std::process::{Command, Stdio};
    let env = dermaga_next_core::shells::environment(std::env::vars_os());
    match Command::new("xdg-open").arg(url).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::null()).spawn() {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
            Ok(())
        }
        Err(e) => Err(format!("Could not open the browser ({})", e.kind())),
    }
}

#[cfg(target_os = "linux")]
pub fn notify(app_id: &str, title: &str, body: &str, clicked: Clicked) {
    let (app_id, title, body) = (app_id.to_string(), title.to_string(), body.to_string());
    std::thread::spawn(move || {
        let shown = notify_rust::Notification::new().appname(&app_id).summary(&title).body(&body).action("default", "Open").show();
        if let Ok(handle) = shown {
            handle.wait_for_action(|action| {
                if action == "default" {
                    clicked();
                }
            });
        }
    });
}

#[cfg(windows)]
pub fn notify(app_id: &str, title: &str, body: &str, clicked: Clicked) {
    let toast = tauri_winrt_notification::Toast::new(app_id).title(title).text1(body).on_activated(move |_| {
        clicked();
        Ok(())
    });
    let _ = toast.show();
}

#[cfg(windows)]
pub use windows_shell::{open_url, reveal, trash};

#[cfg(windows)]
mod windows_shell {
    use super::Result;
    use std::path::Path;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Impl, ILCreateFromPathW, ILFree, IShellItem,
        SHCreateItemFromParsingName, SHOpenFolderAndSelectItems, ShellExecuteW, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO,
        FOF_NO_UI, TSF_DELETE_RECYCLE_IF_POSSIBLE,
    };
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows_core::{implement, Error, Ref, HRESULT, HSTRING, PCWSTR};

    /* Each on a thread of its own, set up the way the shell wants it. */
    fn in_shell<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
        std::thread::spawn(move || {
            // SAFETY: paired with CoUninitialize below, on the same new thread.
            let started = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
            let done = work();
            if started.is_ok() {
                // SAFETY: COM was initialised on this thread just above.
                unsafe { CoUninitialize() };
            }
            done
        })
        .join()
        .unwrap_or_else(|_| Err("The system did not do it".into()))
    }

    /* Refuses a deletion that would not go to the Recycle Bin. */
    #[implement(IFileOperationProgressSink)]
    struct OnlyRecycle;

    #[allow(non_snake_case)]
    impl IFileOperationProgressSink_Impl for OnlyRecycle_Impl {
        fn PreDeleteItem(&self, dwflags: u32, _: Ref<IShellItem>) -> windows_core::Result<()> {
            if dwflags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
                /* E_ABORT */
                return Err(Error::from_hresult(HRESULT(0x8000_4004_u32 as i32)));
            }
            Ok(())
        }
        fn StartOperations(&self) -> windows_core::Result<()> {
            Ok(())
        }
        fn FinishOperations(&self, _: HRESULT) -> windows_core::Result<()> {
            Ok(())
        }
        fn PreRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> windows_core::Result<()> {
            Ok(())
        }
        fn PostRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR, _: HRESULT, _: Ref<IShellItem>) -> windows_core::Result<()> {
            Ok(())
        }
        fn PreMoveItem(&self, _: u32, _: Ref<IShellItem>, _: Ref<IShellItem>, _: &PCWSTR) -> windows_core::Result<()> {
            Ok(())
        }
        fn PostMoveItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            _: HRESULT,
            _: Ref<IShellItem>,
        ) -> windows_core::Result<()> {
            Ok(())
        }
        fn PreCopyItem(&self, _: u32, _: Ref<IShellItem>, _: Ref<IShellItem>, _: &PCWSTR) -> windows_core::Result<()> {
            Ok(())
        }
        fn PostCopyItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            _: HRESULT,
            _: Ref<IShellItem>,
        ) -> windows_core::Result<()> {
            Ok(())
        }
        fn PostDeleteItem(&self, _: u32, _: Ref<IShellItem>, _: HRESULT, _: Ref<IShellItem>) -> windows_core::Result<()> {
            Ok(())
        }
        fn PreNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> windows_core::Result<()> {
            Ok(())
        }
        fn PostNewItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            _: &PCWSTR,
            _: u32,
            _: HRESULT,
            _: Ref<IShellItem>,
        ) -> windows_core::Result<()> {
            Ok(())
        }
        fn UpdateProgress(&self, _: u32, _: u32) -> windows_core::Result<()> {
            Ok(())
        }
        fn ResetTimer(&self) -> windows_core::Result<()> {
            Ok(())
        }
        fn PauseTimer(&self) -> windows_core::Result<()> {
            Ok(())
        }
        fn ResumeTimer(&self) -> windows_core::Result<()> {
            Ok(())
        }
    }

    /// To the Recycle Bin, or not at all.
    pub fn trash(path: &Path) -> Result<()> {
        let name = HSTRING::from(path.as_os_str());
        in_shell(move || {
            let failed = |e: Error| format!("Could not move it to the Recycle Bin ({})", e.message());
            // SAFETY: COM calls on the thread that initialised COM, with live arguments.
            unsafe {
                let operation: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL).map_err(failed)?;
                operation.SetOperationFlags(FOF_NO_UI | FOF_ALLOWUNDO | FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE).map_err(failed)?;
                let item: IShellItem = SHCreateItemFromParsingName(&name, None).map_err(failed)?;
                let sink: IFileOperationProgressSink = OnlyRecycle.into();
                operation.DeleteItem(&item, &sink).map_err(failed)?;
                operation.PerformOperations().map_err(failed)?;
                if operation.GetAnyOperationsAborted().map_err(failed)?.as_bool() {
                    return Err("Could not move it to the Recycle Bin. It was kept.".into());
                }
            }
            Ok(())
        })
    }

    /// Hands a web address to the default browser.
    pub fn open_url(url: &str) -> Result<()> {
        let name = HSTRING::from(url);
        in_shell(move || {
            // SAFETY: both strings live until the call returns.
            let done = unsafe { ShellExecuteW(None, windows_core::w!("open"), &name, PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
            if done.0 as usize > 32 {
                Ok(())
            } else {
                Err("Could not open the browser".into())
            }
        })
    }

    /// Opens the folder with the entry selected; nothing is run.
    pub fn reveal(path: &Path) -> Result<()> {
        let name = HSTRING::from(path.as_os_str());
        in_shell(move || {
            // SAFETY: the list of ids is freed after its one use.
            unsafe {
                let id = ILCreateFromPathW(&name);
                if id.is_null() {
                    return Err("The folder is no longer there.".into());
                }
                let shown = SHOpenFolderAndSelectItems(id, None, 0);
                ILFree(Some(id));
                shown.map_err(|e| format!("Could not show the folder ({})", e.message()))
            }
        })
    }
}
