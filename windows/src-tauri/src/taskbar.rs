use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            GetWindowLongW, SetWindowLongW, GWL_EXSTYLE, STYLESTRUCT, WM_NCDESTROY,
            WM_STYLECHANGING, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
        },
    },
};

// Tao removes the current taskbar button, but Explorer can rebuild the list.
// Give the hidden window a persistent style before its first show.
pub fn install(window: &tauri::WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe { protect(hwnd.0 as HWND) };
}

fn tool_style(style: u32) -> u32 {
    (style & !WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW
}

// Called on the owning UI thread while the window is alive.
unsafe fn protect(hwnd: HWND) {
    if SetWindowSubclass(hwnd, Some(keep_style), 1, 0) == 0 {
        crate::log_line!("codeburn: failed to install taskbar style guard");
    }
    let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    SetWindowLongW(hwnd, GWL_EXSTYLE, tool_style(style) as i32);
}

unsafe extern "system" fn keep_style(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    // Tao can rewrite the entire extended style when window flags change.
    if msg == WM_STYLECHANGING && wp as i32 == GWL_EXSTYLE && lp != 0 {
        let styles = &mut *(lp as *mut STYLESTRUCT);
        styles.styleNew = tool_style(styles.styleNew);
    } else if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(keep_style), id);
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

#[test]
fn taskbar_exclusion_survives_a_native_style_rewrite() {
    use std::ptr::null_mut;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, WS_EX_TRANSPARENT, WS_POPUP,
    };
    unsafe {
        let hwnd = CreateWindowExW(
            WS_EX_APPWINDOW,
            windows_sys::core::w!("STATIC"),
            std::ptr::null(),
            WS_POPUP,
            0,
            0,
            1,
            1,
            null_mut(),
            null_mut(),
            null_mut(),
            std::ptr::null(),
        );
        assert!(!hwnd.is_null());
        protect(hwnd);
        let initial = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        SetWindowLongW(
            hwnd,
            GWL_EXSTYLE,
            (WS_EX_APPWINDOW | WS_EX_TRANSPARENT) as i32,
        );
        let updated = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        assert_ne!(DestroyWindow(hwnd), 0);
        for style in [initial, updated] {
            assert_ne!(style & WS_EX_TOOLWINDOW, 0);
            assert_eq!(style & WS_EX_APPWINDOW, 0);
        }
        assert_ne!(updated & WS_EX_TRANSPARENT, 0);
    }
}
