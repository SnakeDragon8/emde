mod commands;
mod state;

use commands::{code, desktop, document, platform, workspace};
use emde_core::fs::resolve_within_workspace;
use state::AppState;
use std::path::PathBuf;
use std::time::Duration;
use tauri::http::{header::CONTENT_TYPE, Response, StatusCode};
use tauri::{Emitter, Manager, WindowEvent};

fn guess_mime(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("bmp") => "image/bmp",
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn percent_decode(input: &str) -> String {
    let mut out = Vec::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn resolve_external_asset(state: &AppState, raw_abs: &str) -> Option<PathBuf> {
    let candidate = PathBuf::from(raw_abs);
    if !candidate.is_file() {
        return None;
    }
    let clean = desktop::canonical_clean(&candidate);
    let allowed = state.allowed_external_dirs.lock().ok()?;
    for dir in allowed.iter() {
        if clean.starts_with(dir) {
            return Some(clean);
        }
    }
    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let cwd_path = PathBuf::from(&cwd);
            let targets = desktop::parse_launch_args(args.iter().skip(1), Some(&cwd_path));

            if let Some(win) = app.get_webview_window("main") {
                if !targets.is_empty() {
                    if win.is_visible().unwrap_or(false) {
                        let _ = app.emit("emde:open-targets", &targets);
                    } else if let Ok(mut pending) =
                        app.state::<AppState>().pending_launch_targets.lock()
                    {
                        pending.extend(targets);
                    }
                }
                if win.is_minimized().unwrap_or(false) {
                    let _ = win.unminimize();
                }
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            // Capture CLI arguments passed on initial launch (double-clicking .md, right-click menu, terminal)
            let cwd = std::env::current_dir().ok();
            let startup_args: Vec<String> = std::env::args().skip(1).collect();
            let startup_targets = desktop::parse_launch_args(&startup_args, cwd.as_deref());
            if !startup_targets.is_empty() {
                if let Ok(mut pending) = app.state::<AppState>().pending_launch_targets.lock() {
                    *pending = startup_targets;
                }
            }

            // Restore last window size/position/maximized state before first paint reveal
            if let Some(win) = app.get_webview_window("main") {
                desktop::restore_window_geometry(app.handle(), &win);
            }

            // Failsafe: main window starts hidden (`visible: false`) so first paint matches theme
            // with zero white flash; guarantee reveal even if WebView bootstrap stalls or errors.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1200));
                if let Some(win) = handle.get_webview_window("main") {
                    if !win.is_visible().unwrap_or(true) {
                        let _ = win.show();
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    let app = window.app_handle();
                    if let Some(win) = app.get_webview_window("main") {
                        desktop::schedule_window_geometry_save(app, &win);
                    }
                }
                WindowEvent::CloseRequested { .. } => {
                    let app = window.app_handle();
                    if let Some(win) = app.get_webview_window("main") {
                        desktop::save_window_geometry(app, &win);
                    }
                }
                _ => {}
            }
        })
        .register_uri_scheme_protocol("emde-asset", |ctx, request| {
            let state = ctx.app_handle().state::<AppState>();
            let raw_path = request.uri().path().trim_start_matches('/');
            let decoded = percent_decode(raw_path);

            let resolved = if let Some(abs_part) = decoded.strip_prefix("__abs__/") {
                match resolve_external_asset(&state, abs_part) {
                    Some(p) => p,
                    None => {
                        return Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Vec::new())
                            .unwrap();
                    }
                }
            } else {
                let root = match state.workspace_root.lock().ok().and_then(|g| g.clone()) {
                    Some(r) => r,
                    None => {
                        return Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Vec::new())
                            .unwrap();
                    }
                };
                match resolve_within_workspace(&root, &decoded) {
                    Ok(p) if p.is_file() => p,
                    _ => {
                        return Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Vec::new())
                            .unwrap();
                    }
                }
            };

            match std::fs::read(&resolved) {
                Ok(bytes) => Response::builder()
                    .status(StatusCode::OK)
                    .header(CONTENT_TYPE, guess_mime(&resolved))
                    .body(bytes)
                    .unwrap(),
                Err(_) => Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body(Vec::new())
                    .unwrap(),
            }
        })
        .invoke_handler(tauri::generate_handler![
            workspace::open_workspace,
            workspace::open_workspace_bundle,
            workspace::init_workspace_dir,
            workspace::list_workspace_tree,
            workspace::read_markdown_file,
            workspace::write_markdown_file,
            workspace::create_markdown_file,
            workspace::create_workspace_dir,
            workspace::rename_workspace_entry,
            workspace::delete_workspace_entry,
            workspace::stat_workspace_file,
            workspace::save_pasted_asset,
            workspace::extract_html_diagram,
            workspace::read_diagram_source,
            workspace::read_external_file,
            workspace::write_external_file,
            workspace::stat_external_file,
            workspace::save_external_pasted_asset,
            workspace::import_dropped_image,
            code::highlight_code,
            code::analyze_code_syntax,
            code::highlight_markdown_fences,
            code::get_code_folds,
            document::run_proofread_scan,
            document::load_f8_highlights,
            document::save_f8_highlights,
            code::get_hw_status,
            document::check_doc_anchors,
            document::compute_text_diff,
            document::apply_text_hunks,
            document::record_doc_snapshot,
            document::list_doc_snapshots,
            document::read_doc_snapshot,
            code::ensure_code_project,
            code::get_code_engine_status,
            code::analyze_code_semantics,
            code::lookup_code_symbol,
            code::find_code_references,
            code::list_workspace_symbols,
            platform::get_input_method_state,
            platform::open_external_url,
            platform::reveal_main_window,
            platform::set_window_theme,
            desktop::take_pending_launch_targets,
            desktop::inspect_launch_path,
            desktop::set_window_title,
            desktop::toggle_window_fullscreen,
            desktop::reveal_in_explorer,
            desktop::get_windows_integration_status,
            desktop::set_windows_file_associations,
            desktop::set_windows_context_menu,
            desktop::set_windows_cli_path,
            desktop::open_windows_default_apps,
        ])
        .run(tauri::generate_context!())
        .expect("error while running EMDE Tauri application");
}
