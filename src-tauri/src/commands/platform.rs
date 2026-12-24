use serde::{Deserialize, Serialize};
use tauri::window::Color;
use tauri::{AppHandle, Manager};

fn theme_bg_color(theme: &str) -> Color {
    // Matches `--emde-bg-chrome` in `src/themes/{light,sepia,dark}.css` and `THEME_WINDOW_BG`
    match theme {
        "dark" => Color(22, 22, 24, 255),
        "sepia" => Color(237, 234, 224, 255),
        _ => Color(245, 245, 247, 255),
    }
}

#[tauri::command]
pub fn set_window_theme(app: AppHandle, theme: String) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_background_color(Some(theme_bg_color(&theme)));
    }
}

#[tauri::command]
pub fn reveal_main_window(app: AppHandle, theme: String) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_background_color(Some(theme_bg_color(&theme)));
        if !win.is_visible().unwrap_or(false) {
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputMethodState {
    mode: String, // "en" | "zh" | "caps"
    caps_lock: bool,
    ime_chinese: bool,
    hkl: u32,
    open_status: u32,
    conv_mode: u32,
}

#[cfg(target_os = "windows")]
mod win_ime {
    use super::InputMethodState;
    use std::ffi::c_void;
    use std::mem::size_of;

    const VK_CAPITAL: i32 = 0x14;
    const WM_IME_CONTROL: u32 = 0x0283;
    const IMC_GETCONVERSIONMODE: usize = 0x0001;
    const IMC_GETOPENSTATUS: usize = 0x0005;
    const IME_CMODE_NATIVE: usize = 0x0001;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct GuiThreadInfo {
        cb_size: u32,
        flags: u32,
        hwnd_active: *mut c_void,
        hwnd_focus: *mut c_void,
        hwnd_capture: *mut c_void,
        hwnd_menu_owner: *mut c_void,
        hwnd_move_size: *mut c_void,
        hwnd_caret: *mut c_void,
        rc_caret: Rect,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetKeyState(n_virt_key: i32) -> i16;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetParent(hwnd: *mut c_void) -> *mut c_void;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, pgui: *mut GuiThreadInfo) -> i32;
        fn GetKeyboardLayout(id_thread: u32) -> isize;
        fn SendMessageTimeoutW(
            hwnd: *mut c_void,
            msg: u32,
            wparam: usize,
            lparam: isize,
            fu_flags: u32,
            u_timeout: u32,
            lpdw_result: *mut usize,
        ) -> isize;
    }

    #[link(name = "imm32")]
    extern "system" {
        fn ImmGetDefaultIMEWnd(hwnd: *mut c_void) -> *mut c_void;
        fn ImmGetContext(hwnd: *mut c_void) -> *mut c_void;
        fn ImmGetOpenStatus(himc: *mut c_void) -> i32;
        fn ImmGetConversionStatus(
            himc: *mut c_void,
            conversion: *mut u32,
            sentence: *mut u32,
        ) -> i32;
        fn ImmReleaseContext(hwnd: *mut c_void, himc: *mut c_void) -> i32;
    }

    unsafe fn query_hwnd_ime(hwnd: *mut c_void) -> Option<(u32, u32)> {
        if hwnd.is_null() {
            return None;
        }
        let ime_wnd = ImmGetDefaultIMEWnd(hwnd);
        if !ime_wnd.is_null() {
            let mut open_res: usize = 0;
            let mut conv_res: usize = 0;
            let ok_open = SendMessageTimeoutW(
                ime_wnd,
                WM_IME_CONTROL,
                IMC_GETOPENSTATUS,
                0,
                SMTO_ABORTIFHUNG,
                15,
                &mut open_res,
            ) != 0;
            let ok_conv = SendMessageTimeoutW(
                ime_wnd,
                WM_IME_CONTROL,
                IMC_GETCONVERSIONMODE,
                0,
                SMTO_ABORTIFHUNG,
                15,
                &mut conv_res,
            ) != 0;
            if ok_open || ok_conv {
                return Some((open_res as u32, conv_res as u32));
            }
        }
        let himc = ImmGetContext(hwnd);
        if !himc.is_null() {
            let open = ImmGetOpenStatus(himc) != 0;
            let mut conv: u32 = 0;
            let mut sent: u32 = 0;
            let ok = ImmGetConversionStatus(himc, &mut conv, &mut sent) != 0;
            ImmReleaseContext(hwnd, himc);
            if ok {
                return Some((if open { 1 } else { 0 }, conv));
            }
        }
        None
    }

    pub fn query() -> InputMethodState {
        unsafe {
            let caps_lock = (GetKeyState(VK_CAPITAL) & 1) != 0;
            let fg = GetForegroundWindow();
            let mut ime_chinese = false;
            let mut hkl_val: u32 = 0;
            let mut open_status: u32 = 0;
            let mut conv_mode: u32 = 0;

            // Passing idThread = 0 queries the TRUE foreground GUI thread across processes
            // (essential for Tauri + WebView2, where keyboard focus lives in msedgewebview2.exe!).
            let mut gui = GuiThreadInfo {
                cb_size: size_of::<GuiThreadInfo>() as u32,
                flags: 0,
                hwnd_active: std::ptr::null_mut(),
                hwnd_focus: std::ptr::null_mut(),
                hwnd_capture: std::ptr::null_mut(),
                hwnd_menu_owner: std::ptr::null_mut(),
                hwnd_move_size: std::ptr::null_mut(),
                hwnd_caret: std::ptr::null_mut(),
                rc_caret: Rect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
            };
            let ok_gui = GetGUIThreadInfo(0, &mut gui) != 0;

            let focus_hwnd = if ok_gui && !gui.hwnd_focus.is_null() {
                gui.hwnd_focus
            } else if ok_gui && !gui.hwnd_active.is_null() {
                gui.hwnd_active
            } else {
                fg
            };

            if !focus_hwnd.is_null() {
                let mut pid: u32 = 0;
                let focus_tid = GetWindowThreadProcessId(focus_hwnd, &mut pid);
                let hkl = GetKeyboardLayout(focus_tid) as usize;
                hkl_val = (hkl & 0xFFFF) as u32;
                let primary_lang = hkl_val & 0x03FF;
                let is_chinese_layout = primary_lang == 0x04;

                if is_chinese_layout {
                    // Walk focused WebView2 child -> Chromium parent widget -> active -> top-level frame,
                    // picking the first HWND that reports a non-zero IME open/conversion state (or the first valid response).
                    let parent_hwnd = GetParent(focus_hwnd);
                    let candidates = [focus_hwnd, parent_hwnd, gui.hwnd_active, fg];
                    let mut fallback_res: Option<(u32, u32)> = None;
                    let mut chosen: Option<(u32, u32)> = None;
                    for (idx, &cand) in candidates.iter().enumerate() {
                        if cand.is_null() || candidates[..idx].contains(&cand) {
                            continue;
                        }
                        if let Some((open, conv)) = query_hwnd_ime(cand) {
                            if fallback_res.is_none() {
                                fallback_res = Some((open, conv));
                            }
                            if open != 0 || conv != 0 {
                                chosen = Some((open, conv));
                                break;
                            }
                        }
                    }
                    if let Some((open, conv)) = chosen.or(fallback_res) {
                        open_status = open;
                        conv_mode = conv;
                        let native_bit = (conv as usize & IME_CMODE_NATIVE) != 0;
                        // Both open_status != 0 AND IME_CMODE_NATIVE (bit 0) must be set:
                        // - Win11 MS Pinyin `英 拼` sets open=0 while keeping stale conv=0x401, OR sets open=1 with conv=0x400/0.
                        // - Win11 MS Pinyin / Sogou / Rime `中 拼` has open=1 and (conv & 1) == 1.
                        ime_chinese = open != 0 && native_bit;
                    }
                }
            }

            let mode = if caps_lock {
                "caps"
            } else if ime_chinese {
                "zh"
            } else {
                "en"
            };

            InputMethodState {
                mode: mode.to_string(),
                caps_lock,
                ime_chinese,
                hkl: hkl_val,
                open_status,
                conv_mode,
            }
        }
    }
}

#[tauri::command]
pub async fn get_input_method_state() -> InputMethodState {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(win_ime::query)
            .await
            .unwrap_or(InputMethodState {
                mode: "en".to_string(),
                caps_lock: false,
                ime_chinese: false,
                hkl: 0,
                open_status: 0,
                conv_mode: 0,
            })
    }
    #[cfg(not(target_os = "windows"))]
    {
        InputMethodState {
            mode: "en".to_string(),
            caps_lock: false,
            ime_chinese: false,
            hkl: 0,
            open_status: 0,
            conv_mode: 0,
        }
    }
}

#[cfg(target_os = "windows")]
mod win_shell {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn open_url(url: &str) -> Result<(), String> {
        const SW_SHOWNORMAL: i32 = 1;
        let op = to_wide("open");
        let target = to_wide(url);
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if rc > 32 {
            Ok(())
        } else {
            Err(format!("无法打开外部链接 (ShellExecuteW={rc})"))
        }
    }
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim().to_string();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("无效的链接地址".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:"))
    {
        return Err("仅支持打开 http/https/mailto 外部链接".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            win_shell::open_url(&trimmed)
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&trimmed)
                .spawn()
                .map_err(|e| format!("无法打开外部链接：{e}"))?;
            Ok(())
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(&trimmed)
                .spawn()
                .map_err(|e| format!("无法打开外部链接：{e}"))?;
            Ok(())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
