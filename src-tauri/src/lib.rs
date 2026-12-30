mod commands;
pub mod hw_service;
pub mod state;

use commands::{code, desktop, document, hardware, platform, workspace};
use emde_core::fs::resolve_within_roots;
use state::{
    authorize_external_file, collect_allowed_roots, current_root, load_authorized_external_files,
    AppState,
};

const MAX_NON_RANGE_ASSET_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB safety ceiling for non-Range emde-asset:// reads
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::http::{
    header::{
        ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, CONTENT_LENGTH,
        CONTENT_RANGE, CONTENT_TYPE, RANGE,
    },
    Response, StatusCode,
};
use tauri::{Emitter, Manager, WindowEvent};

fn guess_mime(path: &Path) -> &'static str {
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
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("pdf") => "application/pdf",
        Some("epro") | Some("epro2") | Some("zip") => "application/zip",
        Some("enet") => "application/json; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("svd") | Some("xml") => "application/xml; charset=utf-8",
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

fn build_empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.is_empty() {
        // Suffix range: `bytes=-N`
        let suffix = end_s.trim().parse::<u64>().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start = start_s.trim().parse::<u64>().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.trim().is_empty() {
        total - 1
    } else {
        end_s.trim().parse::<u64>().ok()?.min(total - 1)
    };
    (start <= end).then_some((start, end))
}

fn resolve_authorized_asset(state: &AppState, decoded: &str) -> Option<PathBuf> {
    let allowed = collect_allowed_roots(state);
    if allowed.is_empty() {
        return None;
    }
    let root_refs: Vec<&Path> = allowed.iter().map(PathBuf::as_path).collect();
    let candidate = if let Some(abs_part) = decoded.strip_prefix("__abs__/") {
        PathBuf::from(abs_part)
    } else {
        let ws = current_root(state).ok()?;
        ws.join(decoded)
    };
    let resolved = resolve_within_roots(&root_refs, &candidate)?;
    resolved.is_file().then_some(resolved)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let cwd_path = PathBuf::from(&cwd);
            let targets = desktop::parse_launch_args(args.iter().skip(1), Some(&cwd_path));
            let state = app.state::<AppState>();
            for t in &targets {
                if t.kind == "file" {
                    authorize_external_file(Some(app), &state, Path::new(&t.abs_path));
                }
            }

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
            let state = app.state::<AppState>();
            load_authorized_external_files(app.handle(), &state);

            // Capture CLI arguments passed on initial launch (double-clicking .md, right-click menu, terminal)
            let cwd = std::env::current_dir().ok();
            let startup_args: Vec<String> = std::env::args().skip(1).collect();
            let startup_targets = desktop::parse_launch_args(&startup_args, cwd.as_deref());
            if !startup_targets.is_empty() {
                for t in &startup_targets {
                    if t.kind == "file" {
                        authorize_external_file(Some(app.handle()), &state, Path::new(&t.abs_path));
                    }
                }
                if let Ok(mut pending) = state.pending_launch_targets.lock() {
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
                WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                    let app = window.app_handle();
                    let state = app.state::<AppState>();
                    for p in paths {
                        authorize_external_file(Some(app), &state, p);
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
        .register_asynchronous_uri_scheme_protocol("emde-asset", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let raw_path = request.uri().path().trim_start_matches('/').to_string();
            let range_header = request
                .headers()
                .get(RANGE)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());

            tauri::async_runtime::spawn_blocking(move || {
                let state = app.state::<AppState>();
                let decoded = percent_decode(&raw_path);
                let Some(resolved) = resolve_authorized_asset(&state, &decoded) else {
                    responder.respond(build_empty_response(StatusCode::NOT_FOUND));
                    return;
                };
                let mime = guess_mime(&resolved);
                let Ok(meta) = std::fs::metadata(&resolved) else {
                    responder.respond(build_empty_response(StatusCode::NOT_FOUND));
                    return;
                };
                let total = meta.len();

                if let Some(ref range_val) = range_header {
                    let Some((start, end)) = parse_byte_range(range_val, total) else {
                        let resp = Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header(CONTENT_RANGE, format!("bytes */{total}"))
                            .body(Vec::new())
                            .unwrap_or_else(|_| {
                                build_empty_response(StatusCode::RANGE_NOT_SATISFIABLE)
                            });
                        responder.respond(resp);
                        return;
                    };
                    let slice_len = (end - start + 1) as usize;
                    let mut file = match File::open(&resolved) {
                        Ok(f) => f,
                        Err(_) => {
                            responder.respond(build_empty_response(StatusCode::INTERNAL_SERVER_ERROR));
                            return;
                        }
                    };
                    if file.seek(SeekFrom::Start(start)).is_err() {
                        responder.respond(build_empty_response(StatusCode::INTERNAL_SERVER_ERROR));
                        return;
                    }
                    let mut buf = Vec::with_capacity(slice_len);
                    if file.take(slice_len as u64).read_to_end(&mut buf).is_err() {
                        responder.respond(build_empty_response(StatusCode::INTERNAL_SERVER_ERROR));
                        return;
                    }
                    let resp = Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(CONTENT_TYPE, mime)
                        .header(ACCEPT_RANGES, "bytes")
                        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .header(
                            ACCESS_CONTROL_EXPOSE_HEADERS,
                            "Accept-Ranges, Content-Range, Content-Length",
                        )
                        .header(CONTENT_LENGTH, buf.len().to_string())
                        .header(CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
                        .body(buf)
                        .unwrap_or_else(|_| build_empty_response(StatusCode::INTERNAL_SERVER_ERROR));
                    responder.respond(resp);
                    return;
                }

                if total > MAX_NON_RANGE_ASSET_BYTES {
                    responder.respond(build_empty_response(StatusCode::PAYLOAD_TOO_LARGE));
                    return;
                }

                let resp = match std::fs::read(&resolved) {
                    Ok(bytes) => Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, mime)
                        .header(ACCEPT_RANGES, "bytes")
                        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .header(
                            ACCESS_CONTROL_EXPOSE_HEADERS,
                            "Accept-Ranges, Content-Range, Content-Length",
                        )
                        .header(CONTENT_LENGTH, bytes.len().to_string())
                        .body(bytes)
                        .unwrap_or_else(|_| build_empty_response(StatusCode::INTERNAL_SERVER_ERROR)),
                    Err(_) => build_empty_response(StatusCode::INTERNAL_SERVER_ERROR),
                };
                responder.respond(resp);
            });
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
            hardware::get_hw_status,
            hardware::open_binary_source,
            hardware::read_binary_slice,
            hardware::close_binary_source,
            hardware::analyze_hex_block,
            hardware::analyze_hex_diff,
            hardware::inspect_hex_selection,
            hardware::ensure_svd_index,
            hardware::mount_svd_file,
            hardware::set_active_svd_chip,
            hardware::list_svd_chips,
            hardware::list_svd_peripherals,
            hardware::lookup_svd_register,
            hardware::analyze_reg_block,
            hardware::analyze_reg_diff,
            hardware::analyze_memmap_block,
            hardware::analyze_calc_block,
            hardware::ensure_eda_index,
            hardware::list_eda_projects,
            hardware::get_eda_project_overview,
            hardware::lookup_eda_component,
            hardware::lookup_eda_net,
            hardware::search_eda_symbols,
            hardware::search_svd_registers,
            hardware::save_eda_fallback_png,
            hardware::load_annotation_sidecar,
            hardware::create_annotation_for_image,
            hardware::save_annotation_sidecar,
            hardware::generate_agent_rules,
            hardware::export_interactive_html,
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
            code::inspect_source_anchor,
            code::list_workspace_symbols,
            platform::get_input_method_state,
            platform::open_external_url,
            platform::reveal_main_window,
            platform::set_window_theme,
            desktop::take_pending_launch_targets,
            desktop::inspect_launch_path,
            desktop::pick_workspace_dialog,
            desktop::pick_open_file_dialog,
            desktop::pick_save_file_dialog,
            desktop::pick_image_file_dialog,
            desktop::pick_svd_file_dialog,
            desktop::pick_save_html_dialog,
            desktop::set_window_title,
            desktop::toggle_window_fullscreen,
            desktop::reveal_in_explorer,
            desktop::get_windows_integration_status,
            desktop::set_windows_file_associations,
            desktop::set_windows_context_menu,
            desktop::set_windows_cli_path,
            desktop::open_windows_default_apps,
        ])
        .build(tauri::generate_context!())
        .expect("error while building EMDE Tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<AppState>();
                if let Ok(mut g) = state.clangd.lock() {
                    *g = None;
                }
                if let Ok(mut g) = state.watcher.lock() {
                    *g = None;
                }
                if let Ok(mut g) = state.geom_save_tx.lock() {
                    *g = None;
                }
                if let Ok(mut g) = state.binary_buffers.lock() {
                    g.clear();
                };
                if let Ok(mut g) = state.svd_index.lock() {
                    g.clear();
                };
                if let Ok(mut g) = state.svd_registry.write() {
                    g.clear();
                };
                if let Ok(mut g) = state.eda_registry.write() {
                    g.clear();
                };
            }
        });
}
