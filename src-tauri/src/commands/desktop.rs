use crate::state::{current_root, AppState};
use emde_core::workspace::normalize_slashes;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchTarget {
    pub kind: String, // "file" | "dir"
    pub abs_path: String,
    pub parent_dir: String,
    pub project_root: Option<String>,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsIntegrationStatus {
    pub supported: bool,
    pub exe_path: String,
    pub file_assoc_registered: bool,
    pub context_menu_registered: bool,
    pub cli_path_registered: bool,
    pub default_md_prog_id: String,
    pub default_md_label: String,
    pub is_default_md: bool,
}

/// Strip Windows verbatim `\\?\` prefix returned by `std::fs::canonicalize` and normalize to forward slashes.
pub fn clean_path_buf(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

pub fn canonical_clean(path: &Path) -> PathBuf {
    match fs::canonicalize(path) {
        Ok(p) => clean_path_buf(&p),
        Err(_) => clean_path_buf(path),
    }
}

fn is_non_project_stop_dir(dir: &Path) -> bool {
    if dir.parent().is_none() {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let p = canonical_clean(Path::new(&profile));
            if dir == p
                || dir == p.join("Desktop")
                || dir == p.join("Documents")
                || dir == p.join("Downloads")
            {
                return true;
            }
        }
        if let Ok(onedrive) = std::env::var("OneDrive") {
            let od = canonical_clean(Path::new(&onedrive));
            if dir == od || dir == od.join("Desktop") || dir == od.join("Documents") {
                return true;
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let p = canonical_clean(Path::new(&home));
            if dir == p || dir == p.join("Desktop") || dir == p.join("Documents") {
                return true;
            }
        }
    }
    false
}

fn dir_has_project_marker(dir: &Path) -> bool {
    if dir.join(".emde").join("workspace.json").is_file()
        || dir.join("compile_commands.json").is_file()
        || dir.join("CMakeLists.txt").is_file()
        || dir.join("platformio.ini").is_file()
        || dir.join("Makefile").is_file()
        || dir.join("makefile").is_file()
        || dir.join("meson.build").is_file()
        || dir.join("SConstruct").is_file()
        || dir.join("Cargo.toml").is_file()
        || dir.join(".git").exists()
    {
        return true;
    }
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                    let lower = ext.to_ascii_lowercase();
                    if lower == "uvprojx" || lower == "uvproj" || lower == "ewp" {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Walk upward at most 4 levels from a file's directory to locate a genuine workspace/project root,
/// stopping before Desktop/Documents/UserHome/drive root so loose single files never hijack a broad folder.
pub fn find_nearby_project_root(start_dir: &Path) -> Option<String> {
    let mut cur = canonical_clean(start_dir);
    for _ in 0..5 {
        if is_non_project_stop_dir(&cur) {
            break;
        }
        if dir_has_project_marker(&cur) {
            return Some(normalize_slashes(&cur));
        }
        match cur.parent() {
            Some(parent) => cur = parent.to_path_buf(),
            None => break,
        }
    }
    None
}

pub fn build_launch_target(raw: &Path) -> Option<LaunchTarget> {
    if !raw.exists() {
        return None;
    }
    let clean = canonical_clean(raw);
    let abs_path = normalize_slashes(&clean);
    let name = clean
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&abs_path)
        .to_string();

    if clean.is_dir() {
        return Some(LaunchTarget {
            kind: "dir".to_string(),
            abs_path: abs_path.clone(),
            parent_dir: abs_path.clone(),
            project_root: Some(abs_path),
            name,
        });
    }

    if clean.is_file() {
        let parent = clean.parent().unwrap_or(clean.as_path());
        let parent_dir = normalize_slashes(parent);
        let project_root = find_nearby_project_root(parent);
        return Some(LaunchTarget {
            kind: "file".to_string(),
            abs_path,
            parent_dir,
            project_root,
            name,
        });
    }

    None
}

pub fn parse_launch_args<I, S>(args: I, cwd: Option<&Path>) -> Vec<LaunchTarget>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for raw_arg in args {
        let trimmed = raw_arg.as_ref().trim().trim_matches('"');
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        // Ignore internal Tauri / WebView / Windows protocol tokens
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            continue;
        }
        let candidate = {
            let p = PathBuf::from(trimmed);
            if p.is_absolute() {
                p
            } else if let Some(base) = cwd {
                base.join(p)
            } else {
                p
            }
        };
        if let Some(target) = build_launch_target(&candidate) {
            let key = target.abs_path.to_ascii_lowercase();
            if seen.insert(key) {
                targets.push(target);
            }
        }
    }
    targets
}

#[tauri::command]
pub fn take_pending_launch_targets(app: AppHandle) -> Vec<LaunchTarget> {
    let state = app.state::<AppState>();
    let mut guard = match state.pending_launch_targets.lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    std::mem::take(&mut *guard)
}

#[tauri::command]
pub fn inspect_launch_path(path: String) -> Result<LaunchTarget, String> {
    let p = PathBuf::from(path.trim().trim_matches('"'));
    build_launch_target(&p).ok_or_else(|| format!("路径不存在或不可访问：{path}"))
}

// ---------------------------------------------------------------------------
// Window geometry persistence (with multi-monitor safety)
// ---------------------------------------------------------------------------

fn geometry_file_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = fs::create_dir_all(&dir);
    Some(dir.join("window-state.json"))
}

fn read_saved_geometry(app: &AppHandle) -> Option<WindowGeometry> {
    let path = geometry_file_path(app)?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<WindowGeometry>(&raw).ok()
}

pub fn restore_window_geometry(app: &AppHandle, win: &WebviewWindow) {
    let Some(saved) = read_saved_geometry(app) else {
        return;
    };
    if let Ok(mut guard) = app.state::<AppState>().last_window_geometry.lock() {
        *guard = Some(saved.clone());
    }
    if saved.width < 960 || saved.height < 620 {
        return;
    }

    // Validate the saved rectangle intersects at least one active monitor
    // so unplugging a secondary display never traps the window off-screen.
    let mut on_any_monitor = false;
    if let Ok(monitors) = win.available_monitors() {
        let win_right = saved.x.saturating_add(saved.width as i32);
        let win_bottom = saved.y.saturating_add(saved.height as i32);
        for m in monitors {
            let pos = m.position();
            let sz = m.size();
            let m_right = pos.x.saturating_add(sz.width as i32);
            let m_bottom = pos.y.saturating_add(sz.height as i32);
            let overlap_w = win_right.min(m_right) - saved.x.max(pos.x);
            let overlap_h = win_bottom.min(m_bottom) - saved.y.max(pos.y);
            if overlap_w >= 140 && overlap_h >= 90 {
                on_any_monitor = true;
                break;
            }
        }
    }

    if on_any_monitor {
        let _ = win.set_size(PhysicalSize::new(saved.width, saved.height));
        let _ = win.set_position(PhysicalPosition::new(saved.x, saved.y));
    }
    if saved.maximized {
        let _ = win.maximize();
    }
}

/// Capture window geometry purely in memory on the GUI thread (zero disk I/O).
pub fn capture_window_geometry(app: &AppHandle, win: &WebviewWindow) -> Option<WindowGeometry> {
    if win.is_minimized().unwrap_or(false) {
        return None;
    }
    let state = app.state::<AppState>();
    let maximized = win.is_maximized().unwrap_or(false);
    let geom = if maximized {
        // Preserve previous non-maximized bounds in memory so unmaximizing later restores the real size.
        let prev = state
            .last_window_geometry
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or(WindowGeometry {
                x: 120,
                y: 80,
                width: 1360,
                height: 860,
                maximized: true,
            });
        WindowGeometry {
            maximized: true,
            ..prev
        }
    } else {
        let pos = win.outer_position().ok()?;
        let size = win.inner_size().ok()?;
        if size.width < 960 || size.height < 620 {
            return None;
        }
        WindowGeometry {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            maximized: false,
        }
    };
    if let Ok(mut guard) = state.last_window_geometry.lock() {
        *guard = Some(geom.clone());
    }
    Some(geom)
}

/// Atomically persist captured window geometry to disk (safe to run on a background worker thread).
pub fn write_window_geometry(app: &AppHandle, geom: &WindowGeometry) {
    let Some(path) = geometry_file_path(app) else {
        return;
    };
    if let Ok(json) = serde_json::to_string_pretty(geom) {
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}

/// Schedule a trailing-edge background write after 350ms of idle window move/resize activity,
/// keeping the GUI event thread 100% free of disk I/O while guaranteeing final resting bounds are saved.
pub fn schedule_window_geometry_save(app: &AppHandle, win: &WebviewWindow) {
    let Some(geom) = capture_window_geometry(app, win) else {
        return;
    };
    let seq_counter = Arc::clone(&app.state::<AppState>().geom_save_seq);
    let seq = seq_counter.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(350));
        if seq_counter.load(std::sync::atomic::Ordering::Acquire) == seq {
            write_window_geometry(&app_bg, &geom);
        }
    });
}

pub fn save_window_geometry(app: &AppHandle, win: &WebviewWindow) {
    if let Some(geom) = capture_window_geometry(app, win) {
        // Bump sequence so any pending debounced write yields to this final close-time snapshot.
        app.state::<AppState>()
            .geom_save_seq
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        write_window_geometry(app, &geom);
    }
}

// ---------------------------------------------------------------------------
// Native window & Explorer helpers
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn set_window_title(app: AppHandle, title: String) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_title(&title);
    }
}

#[tauri::command]
pub fn toggle_window_fullscreen(app: AppHandle) -> Result<bool, String> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不可用".to_string())?;
    let next = !win.is_fullscreen().unwrap_or(false);
    win.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
pub fn reveal_in_explorer(app: AppHandle, path: String) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("路径为空".to_string());
    }
    let raw = PathBuf::from(trimmed);
    let resolved = if raw.is_absolute() {
        raw
    } else {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        root.join(raw)
    };
    if !resolved.exists() {
        return Err(format!("文件或目录不存在：{}", resolved.display()));
    }
    let clean = canonical_clean(&resolved);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let win_str = clean.to_string_lossy().replace('/', "\\");
        let mut cmd = std::process::Command::new("explorer.exe");
        if clean.is_file() {
            cmd.raw_arg(format!("/select,\"{win_str}\""));
        } else {
            cmd.raw_arg(format!("\"{win_str}\""));
        }
        cmd.spawn()
            .map_err(|e| format!("无法打开资源管理器：{e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("无法打开 Finder：{e}"))?;
        Ok(())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let target = if clean.is_file() {
            clean.parent().unwrap_or(&clean).to_path_buf()
        } else {
            clean
        };
        std::process::Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器：{e}"))?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Windows HKCU Shell Integration (zero UAC admin prompt; works for installer & portable!)
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
mod win_reg {
    use super::WindowsIntegrationStatus;
    use std::ffi::c_void;
    use std::fs;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};

    const HKEY_CURRENT_USER: isize = 0x80000001u32 as isize;
    const KEY_READ: u32 = 0x20019;
    const KEY_WRITE: u32 = 0x20006;
    const KEY_ALL_ACCESS: u32 = 0xF003F;
    const REG_SZ: u32 = 1;
    const REG_EXPAND_SZ: u32 = 2;
    const ERROR_SUCCESS: i32 = 0;

    const SHCNE_ASSOCCHANGED: i32 = 0x08000000;
    const SHCNF_IDLIST: u32 = 0x0000;
    const HWND_BROADCAST: *mut c_void = 0xFFFFusize as *mut c_void;
    const WM_SETTINGCHANGE: u32 = 0x001A;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;

    const MD_DOC_ICO_BYTES: &[u8] = include_bytes!("../../icons/md-doc.ico");

    const MD_EXTENSIONS: &[&str] = &[".md", ".markdown", ".mdown", ".mkd"];
    const SUPPORTED_EXTENSIONS: &[&str] = &[
        ".md", ".markdown", ".mdown", ".mkd", ".c", ".h", ".cpp", ".hpp", ".cc", ".hh", ".s",
        ".asm", ".ld", ".sct", ".txt",
    ];

    #[link(name = "advapi32")]
    extern "system" {
        fn RegCreateKeyExW(
            hkey: isize,
            sub_key: *const u16,
            reserved: u32,
            class: *const u16,
            options: u32,
            sam_desired: u32,
            security_attributes: *const c_void,
            phk_result: *mut isize,
            lpdw_disposition: *mut u32,
        ) -> i32;
        fn RegOpenKeyExW(
            hkey: isize,
            sub_key: *const u16,
            options: u32,
            sam_desired: u32,
            phk_result: *mut isize,
        ) -> i32;
        fn RegSetValueExW(
            hkey: isize,
            value_name: *const u16,
            reserved: u32,
            dw_type: u32,
            data: *const u8,
            cb_data: u32,
        ) -> i32;
        fn RegQueryValueExW(
            hkey: isize,
            value_name: *const u16,
            reserved: *mut u32,
            lp_type: *mut u32,
            lp_data: *mut u8,
            lpcb_data: *mut u32,
        ) -> i32;
        fn RegDeleteValueW(hkey: isize, value_name: *const u16) -> i32;
        fn RegDeleteTreeW(hkey: isize, sub_key: *const u16) -> i32;
        fn RegCloseKey(hkey: isize) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHChangeNotify(event_id: i32, flags: u32, item1: *const c_void, item2: *const c_void);
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    #[link(name = "user32")]
    extern "system" {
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

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn set_reg_str(sub_key: &str, name: Option<&str>, value: &str, expand: bool) -> Result<(), String> {
        unsafe {
            let mut hkey: isize = 0;
            let key_w = to_wide(sub_key);
            let rc = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                key_w.as_ptr(),
                0,
                std::ptr::null(),
                0,
                KEY_WRITE,
                std::ptr::null(),
                &mut hkey,
                std::ptr::null_mut(),
            );
            if rc != ERROR_SUCCESS {
                return Err(format!("写入注册表键失败 ({sub_key}): error {rc}"));
            }
            let val_w = to_wide(value);
            let name_w = name.map(to_wide);
            let name_ptr = name_w
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null());
            let set_rc = RegSetValueExW(
                hkey,
                name_ptr,
                0,
                if expand { REG_EXPAND_SZ } else { REG_SZ },
                val_w.as_ptr() as *const u8,
                (val_w.len() * 2) as u32,
            );
            RegCloseKey(hkey);
            if set_rc != ERROR_SUCCESS {
                return Err(format!("写入注册表值失败 ({sub_key}): error {set_rc}"));
            }
            Ok(())
        }
    }

    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const ERROR_PATH_NOT_FOUND: i32 = 3;

    fn query_reg_str_checked(sub_key: &str, name: Option<&str>) -> Result<Option<String>, String> {
        unsafe {
            let mut hkey: isize = 0;
            let key_w = to_wide(sub_key);
            let open_rc = RegOpenKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, KEY_READ, &mut hkey);
            if open_rc == ERROR_FILE_NOT_FOUND || open_rc == ERROR_PATH_NOT_FOUND {
                return Ok(None);
            }
            if open_rc != ERROR_SUCCESS {
                return Err(format!("读取注册表键失败 ({sub_key}): Win32 error {open_rc}"));
            }
            let name_w = name.map(to_wide);
            let name_ptr = name_w
                .as_ref()
                .map(|v| v.as_ptr())
                .unwrap_or(std::ptr::null());
            let mut reg_type: u32 = 0;
            let mut byte_len: u32 = 0;
            let probe = RegQueryValueExW(
                hkey,
                name_ptr,
                std::ptr::null_mut(),
                &mut reg_type,
                std::ptr::null_mut(),
                &mut byte_len,
            );
            if probe == ERROR_FILE_NOT_FOUND || probe == ERROR_PATH_NOT_FOUND {
                RegCloseKey(hkey);
                return Ok(None);
            }
            if probe != ERROR_SUCCESS {
                RegCloseKey(hkey);
                return Err(format!("查询注册表值长度失败 ({sub_key}): Win32 error {probe}"));
            }
            if reg_type != REG_SZ && reg_type != REG_EXPAND_SZ {
                RegCloseKey(hkey);
                return Err(format!(
                    "注册表值类型异常 ({sub_key}): 期望 REG_SZ/REG_EXPAND_SZ，实际 type={reg_type}"
                ));
            }
            if byte_len == 0 {
                RegCloseKey(hkey);
                return Ok(Some(String::new()));
            }
            let mut buf = vec![0u8; byte_len as usize];
            let rc = RegQueryValueExW(
                hkey,
                name_ptr,
                std::ptr::null_mut(),
                &mut reg_type,
                buf.as_mut_ptr(),
                &mut byte_len,
            );
            RegCloseKey(hkey);
            if rc != ERROR_SUCCESS {
                return Err(format!("读取注册表值数据失败 ({sub_key}): Win32 error {rc}"));
            }
            let wide: Vec<u16> = buf
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let trimmed_len = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
            Ok(Some(
                std::ffi::OsString::from_wide(&wide[..trimmed_len])
                    .to_string_lossy()
                    .to_string(),
            ))
        }
    }

    fn query_reg_str(sub_key: &str, name: Option<&str>) -> Option<String> {
        query_reg_str_checked(sub_key, name).ok().flatten()
    }

    fn delete_reg_tree(sub_key: &str) {
        unsafe {
            let key_w = to_wide(sub_key);
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, key_w.as_ptr());
        }
    }

    fn delete_reg_value(sub_key: &str, value_name: &str) {
        unsafe {
            let mut hkey: isize = 0;
            let key_w = to_wide(sub_key);
            if RegOpenKeyExW(HKEY_CURRENT_USER, key_w.as_ptr(), 0, KEY_ALL_ACCESS, &mut hkey)
                == ERROR_SUCCESS
            {
                let name_w = to_wide(value_name);
                let _ = RegDeleteValueW(hkey, name_w.as_ptr());
                RegCloseKey(hkey);
            }
        }
    }

    fn notify_assoc_changed() {
        unsafe {
            SHChangeNotify(
                SHCNE_ASSOCCHANGED,
                SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
        }
    }

    fn notify_env_changed() {
        unsafe {
            let env_w = to_wide("Environment");
            let mut res: usize = 0;
            let _ = SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                env_w.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                1500,
                &mut res,
            );
        }
    }

    fn current_exe_str() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径：{e}"))?;
        Ok(super::clean_path_buf(&exe)
            .to_string_lossy()
            .replace('/', "\\"))
    }

    fn local_emde_dir() -> Result<PathBuf, String> {
        let local_app = std::env::var("LOCALAPPDATA")
            .map_err(|_| "无法获取 LOCALAPPDATA 路径".to_string())?;
        Ok(PathBuf::from(local_app).join("EMDE"))
    }

    fn ensure_md_icon_file() -> Result<String, String> {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let bundled = dir.join("icons").join("md-doc.ico");
                if bundled.is_file() {
                    return Ok(super::clean_path_buf(&bundled)
                        .to_string_lossy()
                        .replace('/', "\\"));
                }
            }
        }
        let dir = local_emde_dir()?;
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建图标目录：{e}"))?;
        let ico_path = dir.join("md-doc.ico");
        let need_write = fs::read(&ico_path)
            .map(|existing| existing != MD_DOC_ICO_BYTES)
            .unwrap_or(true);
        if need_write {
            fs::write(&ico_path, MD_DOC_ICO_BYTES)
                .map_err(|e| format!("写入文档图标失败：{e}"))?;
        }
        Ok(ico_path.to_string_lossy().replace('/', "\\"))
    }

    fn cli_bin_dir() -> Result<PathBuf, String> {
        Ok(local_emde_dir()?.join("bin"))
    }

    fn friendly_prog_id_label(prog_id: &str) -> String {
        let lower = prog_id.to_ascii_lowercase();
        if lower.is_empty() {
            return "未设置默认程序".to_string();
        }
        if lower.contains("emde") {
            return "EMDE".to_string();
        }
        if lower.contains("typora") {
            return "Typora".to_string();
        }
        if lower.contains("vscode")
            || lower.starts_with("code.")
            || lower == "code"
            || lower.contains("visualstudio")
        {
            return "VS Code".to_string();
        }
        if lower.contains("obsidian") {
            return "Obsidian".to_string();
        }
        if lower.contains("notepad++") {
            return "Notepad++".to_string();
        }
        if lower.contains("notepad") || lower.contains("txtfile") {
            return "记事本".to_string();
        }
        if lower.contains("cursor") {
            return "Cursor".to_string();
        }
        if lower.contains("marktext") {
            return "MarkText".to_string();
        }
        prog_id.to_string()
    }

    fn command_matches_exe(cmd: Option<String>, exe: &str) -> bool {
        match cmd {
            Some(c) => c.to_ascii_lowercase().contains(&exe.to_ascii_lowercase()),
            None => false,
        }
    }

    pub fn status() -> WindowsIntegrationStatus {
        let exe = current_exe_str().unwrap_or_default();
        let file_assoc_registered = command_matches_exe(
            query_reg_str(r"Software\Classes\EMDE.Markdown\shell\open\command", None),
            &exe,
        ) && query_reg_str(r"Software\RegisteredApplications", Some("EMDE")).is_some();

        let context_menu_registered = command_matches_exe(
            query_reg_str(r"Software\Classes\*\shell\EMDE\command", None),
            &exe,
        ) && command_matches_exe(
            query_reg_str(r"Software\Classes\Directory\shell\EMDE\command", None),
            &exe,
        );

        let cli_path_registered = cli_bin_dir()
            .ok()
            .map(|bin_dir| {
                let cmd_file = bin_dir.join("emde.cmd");
                let bin_str = bin_dir.to_string_lossy().to_ascii_lowercase();
                let path_env = query_reg_str("Environment", Some("Path")).unwrap_or_default();
                let in_path = path_env
                    .split(';')
                    .any(|seg| seg.trim().trim_end_matches('\\').to_ascii_lowercase() == bin_str);
                cmd_file.is_file() && in_path
            })
            .unwrap_or(false);

        let default_md_prog_id = query_reg_str(
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.md\UserChoice",
            Some("ProgId"),
        )
        .or_else(|| query_reg_str(r"Software\Classes\.md", None))
        .unwrap_or_default();

        let is_default_md = default_md_prog_id.to_ascii_lowercase().contains("emde");
        let default_md_label = friendly_prog_id_label(&default_md_prog_id);

        WindowsIntegrationStatus {
            supported: true,
            exe_path: exe,
            file_assoc_registered,
            context_menu_registered,
            cli_path_registered,
            default_md_prog_id,
            default_md_label,
            is_default_md,
        }
    }

    pub fn set_file_associations(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
        let exe = current_exe_str()?;
        let exe_name = Path::new(&exe)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("EMDE.exe");

        if enabled {
            let md_icon = ensure_md_icon_file()?;
            let open_cmd = format!("\"{exe}\" \"%1\"");

            // 1. EMDE.Markdown ProgID
            set_reg_str(r"Software\Classes\EMDE.Markdown", None, "EMDE Markdown 文档", false)?;
            set_reg_str(
                r"Software\Classes\EMDE.Markdown",
                Some("FriendlyTypeName"),
                "EMDE Markdown 文档",
                false,
            )?;
            set_reg_str(
                r"Software\Classes\EMDE.Markdown\DefaultIcon",
                None,
                &format!("\"{md_icon}\",0"),
                false,
            )?;
            set_reg_str(
                r"Software\Classes\EMDE.Markdown\shell\open\command",
                None,
                &open_cmd,
                false,
            )?;

            // 2. Applications\<exe_name> (shows cleanly in Windows Open With dialog)
            let app_key = format!(r"Software\Classes\Applications\{exe_name}");
            set_reg_str(
                &app_key,
                Some("FriendlyAppName"),
                "EMDE — 嵌入式 Markdown 编辑器",
                false,
            )?;
            set_reg_str(&format!(r"{app_key}\DefaultIcon"), None, &format!("\"{exe}\",0"), false)?;
            set_reg_str(&format!(r"{app_key}\shell\open\command"), None, &open_cmd, false)?;
            for ext in SUPPORTED_EXTENSIONS {
                set_reg_str(&format!(r"{app_key}\SupportedTypes"), Some(ext), "", false)?;
            }

            // 3. OpenWithProgids for Markdown extensions
            for ext in MD_EXTENSIONS {
                set_reg_str(
                    &format!(r"Software\Classes\{ext}\OpenWithProgids"),
                    Some("EMDE.Markdown"),
                    "",
                    false,
                )?;
            }

            // 4. Default Programs Capabilities (enables Windows 10/11 Settings -> Default Apps)
            set_reg_str(r"Software\EMDE\Capabilities", Some("ApplicationName"), "EMDE", false)?;
            set_reg_str(
                r"Software\EMDE\Capabilities",
                Some("ApplicationDescription"),
                "EMDE — 嵌入式 Markdown 编辑器",
                false,
            )?;
            set_reg_str(
                r"Software\EMDE\Capabilities",
                Some("ApplicationIcon"),
                &format!("\"{exe}\",0"),
                false,
            )?;
            for ext in MD_EXTENSIONS {
                set_reg_str(
                    r"Software\EMDE\Capabilities\FileAssociations",
                    Some(ext),
                    "EMDE.Markdown",
                    false,
                )?;
            }
            set_reg_str(
                r"Software\RegisteredApplications",
                Some("EMDE"),
                r"Software\EMDE\Capabilities",
                false,
            )?;
        } else {
            delete_reg_tree(r"Software\Classes\EMDE.Markdown");
            delete_reg_tree(&format!(r"Software\Classes\Applications\{exe_name}"));
            delete_reg_tree(r"Software\EMDE");
            delete_reg_value(r"Software\RegisteredApplications", "EMDE");
            for ext in MD_EXTENSIONS {
                delete_reg_value(&format!(r"Software\Classes\{ext}\OpenWithProgids"), "EMDE.Markdown");
            }
        }

        notify_assoc_changed();
        Ok(status())
    }

    pub fn set_explorer_context_menu(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
        let exe = current_exe_str()?;
        let icon_val = format!("\"{exe}\",0");

        if enabled {
            // Files
            set_reg_str(r"Software\Classes\*\shell\EMDE", None, "使用 EMDE 打开", false)?;
            set_reg_str(r"Software\Classes\*\shell\EMDE", Some("Icon"), &icon_val, false)?;
            set_reg_str(
                r"Software\Classes\*\shell\EMDE\command",
                None,
                &format!("\"{exe}\" \"%1\""),
                false,
            )?;

            // Folders
            set_reg_str(r"Software\Classes\Directory\shell\EMDE", None, "使用 EMDE 打开", false)?;
            set_reg_str(r"Software\Classes\Directory\shell\EMDE", Some("Icon"), &icon_val, false)?;
            set_reg_str(
                r"Software\Classes\Directory\shell\EMDE\command",
                None,
                &format!("\"{exe}\" \"%1\""),
                false,
            )?;

            // Folder background (best-effort: some third-party shell tools lock Directory\Background\shell read-only)
            if set_reg_str(
                r"Software\Classes\Directory\Background\shell\EMDE",
                None,
                "使用 EMDE 打开",
                false,
            )
            .is_ok()
            {
                let _ = set_reg_str(
                    r"Software\Classes\Directory\Background\shell\EMDE",
                    Some("Icon"),
                    &icon_val,
                    false,
                );
                let _ = set_reg_str(
                    r"Software\Classes\Directory\Background\shell\EMDE\command",
                    None,
                    &format!("\"{exe}\" \"%V\""),
                    false,
                );
            }
        } else {
            delete_reg_tree(r"Software\Classes\*\shell\EMDE");
            delete_reg_tree(r"Software\Classes\Directory\shell\EMDE");
            delete_reg_tree(r"Software\Classes\Directory\Background\shell\EMDE");
        }

        notify_assoc_changed();
        Ok(status())
    }

    pub fn set_cli_path_integration(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
        let exe = current_exe_str()?;
        let bin_dir = cli_bin_dir()?;
        let bin_str = bin_dir.to_string_lossy().replace('/', "\\");
        let cmd_path = bin_dir.join("emde.cmd");

        // Fail closed on any real registry read error (permissions, unexpected type, etc.)
        // so we NEVER overwrite an existing user PATH with a truncated value.
        let existing = query_reg_str_checked("Environment", Some("Path"))
            .map_err(|e| format!("读取当前用户 PATH 失败，已中止修改以防覆盖现有环境变量：{e}"))?
            .unwrap_or_default();
        let mut segments: Vec<String> = existing
            .split(';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let norm_target = bin_str.trim_end_matches('\\').to_ascii_lowercase();

        if enabled {
            fs::create_dir_all(&bin_dir).map_err(|e| format!("创建命令行 shim 目录失败：{e}"))?;
            let shim = format!("@echo off\r\nstart \"\" \"{exe}\" %*\r\n");
            fs::write(&cmd_path, shim).map_err(|e| format!("写入 emde.cmd 失败：{e}"))?;

            let already = segments
                .iter()
                .any(|s| s.trim_end_matches('\\').to_ascii_lowercase() == norm_target);
            if !already {
                segments.push(bin_str);
                set_reg_str("Environment", Some("Path"), &segments.join(";"), true)?;
                notify_env_changed();
            }
        } else {
            let _ = fs::remove_file(&cmd_path);
            let before_len = segments.len();
            segments.retain(|s| s.trim_end_matches('\\').to_ascii_lowercase() != norm_target);
            if segments.len() != before_len {
                set_reg_str("Environment", Some("Path"), &segments.join(";"), true)?;
                notify_env_changed();
            }
        }

        Ok(status())
    }

    pub fn open_default_apps() -> Result<(), String> {
        const SW_SHOWNORMAL: i32 = 1;
        let op = to_wide("open");
        let target = to_wide("ms-settings:defaultapps");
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
            Err(format!("无法打开 Windows 默认应用设置 (code={rc})"))
        }
    }
}

#[tauri::command]
pub async fn get_windows_integration_status() -> WindowsIntegrationStatus {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(win_reg::status)
            .await
            .unwrap_or_else(|_| WindowsIntegrationStatus {
                supported: false,
                exe_path: String::new(),
                file_assoc_registered: false,
                context_menu_registered: false,
                cli_path_registered: false,
                default_md_prog_id: String::new(),
                default_md_label: String::new(),
                is_default_md: false,
            })
    }
    #[cfg(not(target_os = "windows"))]
    {
        WindowsIntegrationStatus {
            supported: false,
            exe_path: String::new(),
            file_assoc_registered: false,
            context_menu_registered: false,
            cli_path_registered: false,
            default_md_prog_id: String::new(),
            default_md_label: String::new(),
            is_default_md: false,
        }
    }
}

#[tauri::command]
pub async fn set_windows_file_associations(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(move || win_reg::set_file_associations(enabled))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Err("当前系统不支持 Windows 注册表文件关联".to_string())
    }
}

#[tauri::command]
pub async fn set_windows_context_menu(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(move || win_reg::set_explorer_context_menu(enabled))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Err("当前系统不支持 Windows 资源管理器右键菜单".to_string())
    }
}

#[tauri::command]
pub async fn set_windows_cli_path(enabled: bool) -> Result<WindowsIntegrationStatus, String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(move || win_reg::set_cli_path_integration(enabled))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Err("当前系统不支持 Windows 用户 PATH 注册".to_string())
    }
}

#[tauri::command]
pub fn open_windows_default_apps() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        win_reg::open_default_apps()
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("当前系统不支持打开 Windows 默认应用设置".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_windows_verbatim_prefix() {
        let p = clean_path_buf(Path::new(r"\\?\D:\Desktop\workspace\EMDE\README.md"));
        assert_eq!(p, PathBuf::from(r"D:\Desktop\workspace\EMDE\README.md"));
        let unc = clean_path_buf(Path::new(r"\\?\UNC\server\share\doc.md"));
        assert_eq!(unc, PathBuf::from(r"\\server\share\doc.md"));
    }

    #[test]
    fn parses_existing_file_and_ignores_flags() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cargo_toml = manifest_dir.join("Cargo.toml");
        let args = vec![
            "--inspect".to_string(),
            cargo_toml.to_string_lossy().to_string(),
            cargo_toml.to_string_lossy().to_string(),
            "https://example.com".to_string(),
        ];
        let parsed = parse_launch_args(&args, None);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].kind, "file");
        assert_eq!(parsed[0].name, "Cargo.toml");
        assert!(parsed[0].project_root.is_some());
    }
}
