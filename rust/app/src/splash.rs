// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
//! A small window with the logo while a slow start has nothing else to show: the first start of
//! a downloaded program can take seconds before WebView2 has a page. Native, on a thread of its
//! own, and nothing depends on it: if it cannot be shown, the program starts as before.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, EndPaint, SetDIBitsToDevice, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, PAINTSTRUCT,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::{GetDpiForSystem, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, PeekMessageW, RegisterClassExW, ShowWindow, SystemParametersInfoW,
    TranslateMessage, MA_NOACTIVATE, MSG, PM_REMOVE, SPI_GETWORKAREA, SW_SHOWNOACTIVATE, WM_MOUSEACTIVATE, WM_PAINT, WNDCLASSEXW,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
};

/* A start that is quicker than this shows no splash. */
const AFTER: Duration = Duration::from_millis(400);
const LONGEST: Duration = Duration::from_secs(30);
const WIDTH: i32 = 376;
const HEIGHT: i32 = 144;

/* The card drawn by build.rs at the usual scales: BGRA, top row first. */
const CARDS: [(i32, &[u8]); 5] = [
    (100, include_bytes!(concat!(env!("OUT_DIR"), "/splash-100.bin"))),
    (125, include_bytes!(concat!(env!("OUT_DIR"), "/splash-125.bin"))),
    (150, include_bytes!(concat!(env!("OUT_DIR"), "/splash-150.bin"))),
    (175, include_bytes!(concat!(env!("OUT_DIR"), "/splash-175.bin"))),
    (200, include_bytes!(concat!(env!("OUT_DIR"), "/splash-200.bin"))),
];

static READY: AtomicBool = AtomicBool::new(false);
static SCALE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// The page is there, or never will be.
pub fn done() {
    READY.store(true, Ordering::SeqCst);
}

/// `age` is how long the process has been running. `shown` is told when the window appears.
pub fn start(age: Duration, shown: impl FnOnce() + Send + 'static) {
    let started = Instant::now();
    let _ = std::thread::Builder::new().name("splash".into()).spawn(move || {
        while started.elapsed() + age < AFTER {
            std::thread::sleep(Duration::from_millis(10));
            if READY.load(Ordering::SeqCst) {
                return;
            }
        }
        if READY.load(Ordering::SeqCst) {
            return;
        }
        let Some(window) = create() else { return };
        shown();
        // SAFETY: an ordinary message loop of the thread that made the window.
        unsafe {
            let mut message: MSG = std::mem::zeroed();
            while !READY.load(Ordering::SeqCst) && started.elapsed() < LONGEST {
                while PeekMessageW(&mut message, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            DestroyWindow(window);
        }
    });
}

unsafe extern "system" fn procedure(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match message {
        /* A click on it does not take the focus. */
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_PAINT => {
            let (scale, pixels) = CARDS[SCALE.load(Ordering::SeqCst)];
            let (width, height) = (WIDTH * scale / 100, HEIGHT * scale / 100);
            // SAFETY: the structures are valid, and `pixels` holds width × height × 4 bytes.
            unsafe {
                let mut paint: PAINTSTRUCT = std::mem::zeroed();
                let context = BeginPaint(window, &mut paint);
                let mut info: BITMAPINFO = std::mem::zeroed();
                info.bmiHeader = BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    ..std::mem::zeroed()
                };
                SetDIBitsToDevice(
                    context,
                    0,
                    0,
                    width as u32,
                    height as u32,
                    0,
                    0,
                    0,
                    height as u32,
                    pixels.as_ptr().cast(),
                    &info,
                    DIB_RGB_COLORS,
                );
                EndPaint(window, &paint);
            }
            0
        }
        // SAFETY: passed on as received.
        _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
}

fn create() -> Option<HWND> {
    let class: Vec<u16> = "DermagaSplash\0".encode_utf16().collect();
    // SAFETY: plain calls with structures that live through them; the class name is terminated.
    unsafe {
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let percent = (GetDpiForSystem() * 100 / 96) as i32;
        let best = (0..CARDS.len()).min_by_key(|&i| (CARDS[i].0 - percent).abs()).unwrap_or(0);
        SCALE.store(best, Ordering::SeqCst);
        let (width, height) = (WIDTH * CARDS[best].0 / 100, HEIGHT * CARDS[best].0 / 100);
        let instance = GetModuleHandleW(std::ptr::null());
        let mut kind: WNDCLASSEXW = std::mem::zeroed();
        kind.cbSize = std::mem::size_of::<WNDCLASSEXW>() as u32;
        kind.lpfnWndProc = Some(procedure);
        kind.hInstance = instance;
        kind.lpszClassName = class.as_ptr();
        RegisterClassExW(&kind);
        let mut area: RECT = std::mem::zeroed();
        SystemParametersInfoW(SPI_GETWORKAREA, 0, std::ptr::from_mut(&mut area).cast(), 0);
        /* No button in the task bar, and the focus stays where it is. */
        let window = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST,
            class.as_ptr(),
            class.as_ptr(),
            WS_POPUP,
            area.left + (area.right - area.left - width) / 2,
            area.top + (area.bottom - area.top - height) / 2,
            width,
            height,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        );
        if window.is_null() {
            return None;
        }
        ShowWindow(window, SW_SHOWNOACTIVATE);
        Some(window)
    }
}
