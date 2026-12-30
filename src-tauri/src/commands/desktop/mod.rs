use crate::state::{
    authorize_external_file, current_root, is_external_path_authorized, AppState,
};
use emde_core::fs::{atomic_write, resolve_within_workspace};
use emde_core::workspace::normalize_slashes;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[cfg(target_os = "windows")]
mod win_reg;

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

/// Strip Windows verbatim `\\?\` / `\\?\UNC\` prefix via authoritative `emde_core::fs::normalize_path`.
pub fn clean_path_buf(path: &Path) -> PathBuf {
    emde_core::fs::normalize_path(path)
}

pub fn canonical_clean(path: &Path) -> PathBuf {
    emde_core::fs::canonical_normalized(path)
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
pub async fn inspect_launch_path(app: AppHandle, path: String) -> Result<LaunchTarget, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(path.trim().trim_matches('"'));
        let state = app.state::<AppState>();
        if !is_external_path_authorized(&state, &p) {
            return Err(format!("路径未获授权访问：{path}"));
        }
        build_launch_target(&p).ok_or_else(|| format!("路径不存在或不可访问：{path}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ==================== Rust-Mediated Native Dialogs (Auto-Authorize Picked Paths) ==================== */

#[tauri::command]
pub async fn pick_workspace_dialog(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title("打开工作区目录")
            .blocking_pick_folder();
        Ok(picked
            .and_then(|fp| fp.into_path().ok())
            .map(|p| normalize_slashes(&p)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_open_file_dialog(app: AppHandle) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title("打开文件")
            .add_filter("Markdown 文档", &["md", "markdown", "mdown", "mkd"])
            .add_filter(
                "嵌入式源码与脚本",
                &[
                    "c", "h", "cpp", "hpp", "cc", "hh", "s", "S", "asm", "ld", "lds", "sct",
                    "cmake", "txt", "json", "yaml", "yml",
                ],
            )
            .add_filter("所有文件", &["*"])
            .blocking_pick_files();
        let state = app.state::<AppState>();
        let mut out = Vec::new();
        if let Some(files) = picked {
            for fp in files {
                if let Ok(p) = fp.into_path() {
                    authorize_external_file(Some(&app), &state, &p);
                    out.push(normalize_slashes(&p));
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_save_file_dialog(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app
            .dialog()
            .file()
            .set_title("另存为")
            .add_filter("Markdown 文档", &["md", "markdown"])
            .add_filter("所有文件", &["*"]);
        if let Some(name) = default_name.filter(|s| !s.trim().is_empty()) {
            builder = builder.set_file_name(name);
        }
        let picked = builder.blocking_save_file();
        if let Some(p) = picked.and_then(|fp| fp.into_path().ok()) {
            let state = app.state::<AppState>();
            authorize_external_file(Some(&app), &state, &p);
            return Ok(Some(normalize_slashes(&p)));
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_image_file_dialog(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title("选择要插入的图片")
            .add_filter(
                "图片文件",
                &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"],
            )
            .blocking_pick_file();
        if let Some(p) = picked.and_then(|fp| fp.into_path().ok()) {
            let state = app.state::<AppState>();
            authorize_external_file(Some(&app), &state, &p);
            return Ok(Some(normalize_slashes(&p)));
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_svd_file_dialog(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title("选择 CMSIS-SVD 芯片定义文件")
            .add_filter("CMSIS-SVD", &["svd", "xml"])
            .blocking_pick_file();
        if let Some(p) = picked.and_then(|fp| fp.into_path().ok()) {
            let state = app.state::<AppState>();
            authorize_external_file(Some(&app), &state, &p);
            return Ok(Some(normalize_slashes(&p)));
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pick_save_html_dialog(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app
            .dialog()
            .file()
            .set_title("导出单文件交互式 HTML")
            .add_filter("HTML 文档", &["html", "htm"]);
        if let Some(name) = default_name.filter(|s| !s.trim().is_empty()) {
            builder = builder.set_file_name(name);
        }
        let picked = builder.blocking_save_file();
        if let Some(p) = picked.and_then(|fp| fp.into_path().ok()) {
            let state = app.state::<AppState>();
            authorize_external_file(Some(&app), &state, &p);
            return Ok(Some(normalize_slashes(&p)));
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Window geometry persistence (with multi-monitor safety & single debouncer thread)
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
        let _ = atomic_write(&path, json.as_bytes());
    }
}

/// Schedule a trailing-edge background write via a single persistent debouncer thread,
/// avoiding spawning a thread per move/resize event while guaranteeing final bounds are saved.
pub fn schedule_window_geometry_save(app: &AppHandle, win: &WebviewWindow) {
    let Some(geom) = capture_window_geometry(app, win) else {
        return;
    };
    let state = app.state::<AppState>();
    let seq_counter = Arc::clone(&state.geom_save_seq);
    let seq = seq_counter.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;

    let tx_opt = {
        let Ok(mut guard) = state.geom_save_tx.lock() else {
            return;
        };
        if guard.is_none() {
            let (tx, rx) = mpsc::channel::<(u64, WindowGeometry)>();
            let app_bg = app.clone();
            let seq_bg = Arc::clone(&seq_counter);
            let _ = std::thread::Builder::new()
                .name("emde-geom-save".to_string())
                .spawn(move || {
                    let debounce = std::time::Duration::from_millis(350);
                    while let Ok((mut latest_seq, mut latest_geom)) = rx.recv() {
                        loop {
                            match rx.recv_timeout(debounce) {
                                Ok((next_seq, next_geom)) => {
                                    latest_seq = next_seq;
                                    latest_geom = next_geom;
                                }
                                Err(mpsc::RecvTimeoutError::Timeout) => {
                                    if seq_bg.load(std::sync::atomic::Ordering::Acquire)
                                        == latest_seq
                                    {
                                        write_window_geometry(&app_bg, &latest_geom);
                                    }
                                    break;
                                }
                                Err(mpsc::RecvTimeoutError::Disconnected) => return,
                            }
                        }
                    }
                });
            *guard = Some(tx);
        }
        guard.clone()
    };

    if let Some(tx) = tx_opt {
        let _ = tx.send((seq, geom));
    }
}

pub fn save_window_geometry(app: &AppHandle, win: &WebviewWindow) {
    if let Some(geom) = capture_window_geometry(app, win) {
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
pub async fn reveal_in_explorer(app: AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err("路径为空".to_string());
        }
        let state = app.state::<AppState>();
        let raw = PathBuf::from(trimmed);
        let resolved = if raw.is_absolute() {
            if !is_external_path_authorized(&state, &raw) {
                return Err("拒绝访问未授权的外部路径".to_string());
            }
            raw
        } else {
            let root = current_root(&state)?;
            resolve_within_workspace(&root, trimmed)
                .map_err(|e| format!("无效的工作区路径：{e}"))?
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
    })
    .await
    .map_err(|e| e.to_string())?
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
pub async fn set_windows_file_associations(
    enabled: bool,
) -> Result<WindowsIntegrationStatus, String> {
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
pub async fn open_windows_default_apps() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(win_reg::open_default_apps)
            .await
            .map_err(|e| e.to_string())?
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
