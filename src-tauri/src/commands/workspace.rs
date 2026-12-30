use crate::commands::desktop::canonical_clean;
use crate::state::{
    bump_epoch, canonicalize_for_auth, current_config, current_epoch, current_root,
    invalidate_allowed_roots_cache, is_external_path_authorized, resolve_extra_watch_dirs,
    resolve_project_root, AppState,
};
use emde_code::cache::{
    invalidate_paths, invalidate_workspace, register_watched_root, unregister_watched_root,
};
use emde_core::diagram::{
    extract_html_diagram as core_extract_diagram, read_diagram_source as core_read_diagram,
    ExtractedDiagram,
};
use emde_core::fs::{
    create_workspace_dir as core_create_dir, delete_workspace_entry as core_delete_entry,
    list_workspace_tree as core_list_tree, read_text_file,
    rename_workspace_entry as core_rename_entry, resolve_within_workspace,
    save_external_asset_bytes as core_save_ext_asset_bytes,
    save_external_pasted_asset as core_save_ext_asset, save_pasted_asset as core_save_asset,
    save_workspace_asset_bytes as core_save_ws_asset_bytes, stat_workspace_file as core_stat_file,
    write_text_file, FileStatInfo, SavedAsset, TreeNode,
};
use emde_core::history::record_save_transition;
use emde_core::watcher::WorkspaceWatcher;
use emde_core::workspace::{discover_workspace, init_workspace_config, WorkspaceDiscovery};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundle {
    pub discovery: WorkspaceDiscovery,
    pub tree: Vec<TreeNode>,
    pub files: HashMap<String, String>,
}

fn collect_tree_files(nodes: &[TreeNode], out: &mut Vec<String>) {
    for node in nodes {
        if node.is_dir {
            collect_tree_files(&node.children, out);
        } else {
            out.push(node.rel_path.clone());
        }
    }
}

fn is_markdown_rel_path(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    lower.ends_with(".md")
        || lower.ends_with(".markdown")
        || lower.ends_with(".mdown")
        || lower.ends_with(".mkd")
        || lower.ends_with(".mkdn")
        || lower.ends_with(".mdwn")
}

fn clear_watched_code_roots(state: &AppState) {
    if let Ok(mut guard) = state.watched_code_roots.lock() {
        for prev in guard.drain(..) {
            unregister_watched_root(&prev);
        }
    }
}

fn spawn_workspace_watcher(
    app: AppHandle,
    ws_root: PathBuf,
    extra_watch_dirs: Vec<PathBuf>,
    epoch: u64,
) {
    std::thread::spawn(move || {
        let app_emit = app.clone();
        let ws_root_cb = ws_root.clone();
        let watched_extra_cb = extra_watch_dirs.clone();
        let watched_extra_reg = extra_watch_dirs.clone();
        let started = WorkspaceWatcher::start(ws_root.clone(), extra_watch_dirs, move |ev| {
            let st = app_emit.state::<AppState>();
            if current_epoch(&st) != epoch {
                return;
            }
            // Surgical per-file invalidation when only source files changed; reserve full
            // workspace eviction for config / IDE project structure changes.
            if ev.config_changed || ev.ide_project_changed {
                invalidate_workspace(&ws_root_cb);
                for dir in &watched_extra_cb {
                    invalidate_workspace(dir);
                }
            } else if !ev.source_paths.is_empty() {
                let abs_paths: Vec<PathBuf> = ev
                    .source_paths
                    .iter()
                    .map(|rel| {
                        let p = PathBuf::from(rel);
                        if p.is_absolute() {
                            p
                        } else {
                            ws_root_cb.join(p)
                        }
                    })
                    .collect();
                invalidate_paths(&abs_paths);
            }
            if ev.ide_project_changed || ev.compile_commands_changed {
                if let Ok(mut ci_g) = st.compile_info.lock() {
                    *ci_g = None;
                }
                if let Ok(mut cl_g) = st.clangd.lock() {
                    *cl_g = None;
                }
            }
            if ev.config_changed
                || ev
                    .hardware_paths
                    .iter()
                    .any(|p| p.to_ascii_lowercase().ends_with(".svd"))
            {
                if let Ok(mut s_g) = st.svd_index.lock() {
                    s_g.clear();
                }
                if let Ok(mut r_g) = st.svd_registry.write() {
                    r_g.clear();
                }
            }
            if ev.config_changed
                || ev.hardware_paths.iter().any(|p| {
                    let l = p.to_ascii_lowercase();
                    l.ends_with(".epro2") || l.ends_with(".epro") || l.ends_with(".enet")
                })
            {
                if let Ok(mut e_g) = st.eda_registry.write() {
                    e_g.clear();
                }
            }
            if ev.config_changed {
                let mut watch_dirs_changed = false;
                let mut next_watch_dirs = Vec::new();
                if let Ok(disc) = discover_workspace(&ws_root_cb) {
                    next_watch_dirs = resolve_extra_watch_dirs(&ws_root_cb, &disc.config);
                    watch_dirs_changed = next_watch_dirs != watched_extra_cb;
                    for dir in &next_watch_dirs {
                        invalidate_workspace(dir);
                    }
                    if let Ok(mut cfg_g) = st.workspace_config.lock() {
                        *cfg_g = disc.config;
                    }
                    invalidate_allowed_roots_cache(&st);
                }
                if let Ok(mut ci_g) = st.compile_info.lock() {
                    *ci_g = None;
                }
                if let Ok(mut cl_g) = st.clangd.lock() {
                    *cl_g = None;
                }
                if watch_dirs_changed {
                    spawn_workspace_watcher(
                        app_emit.clone(),
                        ws_root_cb.clone(),
                        next_watch_dirs,
                        epoch,
                    );
                }
            }
            let _ = app_emit.emit("emde:fs-change", ev);
        })
        .ok();
        if let Some(watcher) = started {
            let st = app.state::<AppState>();
            if current_epoch(&st) == epoch {
                clear_watched_code_roots(&st);
                let mut roots = Vec::with_capacity(1 + watched_extra_reg.len());
                register_watched_root(&ws_root);
                roots.push(ws_root);
                for dir in &watched_extra_reg {
                    if dir.is_dir() {
                        register_watched_root(dir);
                        roots.push(dir.clone());
                    }
                }
                if let Ok(mut guard) = st.watched_code_roots.lock() {
                    *guard = roots;
                }
                if let Ok(mut w_guard) = st.watcher.lock() {
                    *w_guard = Some(watcher);
                }
            }
        }
    });
}

fn activate_workspace_inner(
    app: &AppHandle,
    state: &AppState,
    path: &str,
) -> Result<(WorkspaceDiscovery, PathBuf), String> {
    let input = PathBuf::from(path);
    if !input.is_dir() {
        return Err(format!("目录不存在：{path}"));
    }
    let discovery = discover_workspace(&input).map_err(|e| e.to_string())?;
    let ws_root = PathBuf::from(&discovery.workspace_root);
    let extra_watch_dirs = resolve_extra_watch_dirs(&ws_root, &discovery.config);

    let epoch = bump_epoch(state);

    let prev_root = state.workspace_root.lock().ok().and_then(|g| g.clone());
    let prev_cfg = current_config(state);
    if let Some(ref prev) = prev_root {
        invalidate_workspace(prev);
        if let Some(prev_proj) = resolve_project_root(prev, &prev_cfg) {
            invalidate_workspace(&prev_proj);
        }
    }
    invalidate_workspace(&ws_root);
    for dir in &extra_watch_dirs {
        invalidate_workspace(dir);
    }

    {
        let mut guard = state.workspace_root.lock().map_err(|e| e.to_string())?;
        *guard = Some(ws_root.clone());
    }
    {
        let mut guard = state.workspace_config.lock().map_err(|e| e.to_string())?;
        *guard = discovery.config.clone();
    }
    invalidate_allowed_roots_cache(state);
    // Reset cached compile database, clangd, binary buffers, and previous watcher on workspace switch (strict cold-start!).
    // Move heavy process/watcher handles out of their locks and drop them on a detached thread so
    // workspace activation never stalls waiting for `clangd` process termination.
    if let Ok(mut g) = state.compile_info.lock() {
        *g = None;
    }
    let old_clangd = state.clangd.lock().ok().and_then(|mut g| g.take());
    clear_watched_code_roots(state);
    let old_watcher = state.watcher.lock().ok().and_then(|mut g| g.take());
    if old_clangd.is_some() || old_watcher.is_some() {
        std::thread::spawn(move || {
            drop(old_watcher);
            drop(old_clangd);
        });
    }
    if let Ok(mut b_guard) = state.binary_buffers.lock() {
        b_guard.clear();
    }
    if let Ok(mut s_guard) = state.svd_index.lock() {
        s_guard.clear();
    }
    if let Ok(mut r_guard) = state.svd_registry.write() {
        r_guard.clear();
    }
    if let Ok(mut e_guard) = state.eda_registry.write() {
        e_guard.clear();
    }
    if let Ok(mut h_guard) = state.hw_status.lock() {
        *h_guard = None;
    }

    // Start debounced filesystem watcher off the critical boot path so slow OS recursive watch
    // registration never delays initial workspace opening and first document paint.
    spawn_workspace_watcher(app.clone(), ws_root.clone(), extra_watch_dirs, epoch);

    Ok((discovery, ws_root))
}

#[tauri::command]
pub async fn open_workspace(
    path: String,
    app: AppHandle,
) -> Result<WorkspaceDiscovery, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (discovery, _) = activate_workspace_inner(&app, &state, &path)?;
        Ok(discovery)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Single-roundtrip workspace bootstrap: opens workspace, lists tree, and pre-reads initial tab files
/// in one Rust invocation instead of 3+ sequential cold-start IPC roundtrips.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum WorkspaceBundleResponse {
    Loaded(Box<WorkspaceBundle>),
    SkippedPendingLaunch,
}

#[tauri::command]
pub async fn open_workspace_bundle(
    path: String,
    tab_paths: Vec<String>,
    fallback_if_empty: Option<bool>,
    skip_if_pending_launch: Option<bool>,
    app: AppHandle,
) -> Result<WorkspaceBundleResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if skip_if_pending_launch.unwrap_or(false) {
            let has_pending = state
                .pending_launch_targets
                .lock()
                .map(|g| !g.is_empty())
                .unwrap_or(false);
            if has_pending {
                return Ok(WorkspaceBundleResponse::SkippedPendingLaunch);
            }
        }
        let (discovery, ws_root) = activate_workspace_inner(&app, &state, &path)?;
        let tree = core_list_tree(&ws_root, 8).map_err(|e| e.to_string())?;

        let mut all_files = Vec::new();
        collect_tree_files(&tree, &mut all_files);
        let valid_files: HashSet<&str> = all_files.iter().map(|s| s.as_str()).collect();

        let mut files = HashMap::new();
        for rel in &tab_paths {
            if valid_files.contains(rel.as_str()) && !files.contains_key(rel) {
                if let Ok(content) = read_text_file(&ws_root, rel) {
                    files.insert(rel.clone(), content);
                }
            }
        }

        if files.is_empty() && fallback_if_empty.unwrap_or(true) {
            let mut markdown: Vec<&String> = all_files
                .iter()
                .filter(|rel| is_markdown_rel_path(rel))
                .collect();
            if let Some(pos) = markdown
                .iter()
                .position(|rel| rel.eq_ignore_ascii_case("readme.md"))
            {
                if pos > 0 {
                    let readme = markdown.remove(pos);
                    markdown.insert(0, readme);
                }
            }
            for rel in markdown {
                if let Ok(content) = read_text_file(&ws_root, rel) {
                    files.insert(rel.clone(), content);
                    break;
                }
            }
        }

        Ok(WorkspaceBundleResponse::Loaded(Box::new(WorkspaceBundle {
            discovery,
            tree,
            files,
        })))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn init_workspace_dir(app: AppHandle) -> Result<WorkspaceDiscovery, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let disc = init_workspace_config(&root).map_err(|e| e.to_string())?;
        if let Ok(mut g) = state.workspace_config.lock() {
            *g = disc.config.clone();
        }
        invalidate_allowed_roots_cache(&state);
        Ok(disc)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_workspace_tree(app: AppHandle) -> Result<Vec<TreeNode>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_list_tree(&root, 8).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_markdown_file(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        read_text_file(&root, &path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_markdown_file(
    app: AppHandle,
    path: String,
    content: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let prev = read_text_file(&root, &path).ok();
        write_text_file(&root, &path, &content).map_err(|e| e.to_string())?;
        let _ = record_save_transition(&root, &path, prev.as_deref(), &content);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_markdown_file(
    app: AppHandle,
    rel_path: String,
    initial_content: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let full = resolve_within_workspace(&root, &rel_path).map_err(|e| e.to_string())?;
        if full.exists() {
            return Err(format!("文件已存在：{rel_path}"));
        }
        write_text_file(&root, &rel_path, &initial_content).map_err(|e| e.to_string())?;
        Ok(emde_core::workspace::normalize_slashes(&full))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_workspace_dir(app: AppHandle, rel_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_create_dir(&root, &rel_path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rename_workspace_entry(
    app: AppHandle,
    old_rel_path: String,
    new_rel_path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let old_full = resolve_within_workspace(&root, &old_rel_path).ok();
        let was_file = old_full.as_ref().is_some_and(|p| p.is_file());
        core_rename_entry(&root, &old_rel_path, &new_rel_path).map_err(|e| e.to_string())?;
        if was_file {
            if !(is_markdown_rel_path(&old_rel_path) && is_markdown_rel_path(&new_rel_path)) {
                let mut changed = Vec::with_capacity(2);
                if let Some(p) = old_full {
                    changed.push(p);
                }
                if let Ok(new_full) = resolve_within_workspace(&root, &new_rel_path) {
                    changed.push(new_full);
                }
                invalidate_paths(&changed);
            }
        } else {
            invalidate_workspace(&root);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_workspace_entry(app: AppHandle, rel_path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let full = resolve_within_workspace(&root, &rel_path).ok();
        let was_file = full.as_ref().is_some_and(|p| p.is_file());
        core_delete_entry(&root, &rel_path).map_err(|e| e.to_string())?;
        if was_file {
            if !is_markdown_rel_path(&rel_path) {
                if let Some(p) = full {
                    invalidate_paths(&[p]);
                }
            }
        } else {
            invalidate_workspace(&root);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn stat_workspace_file(app: AppHandle, path: String) -> Result<FileStatInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_stat_file(&root, &path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_pasted_asset(
    app: AppHandle,
    current_doc_path: Option<String>,
    ext: String,
    base64_data: String,
) -> Result<SavedAsset, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_save_asset(&root, current_doc_path.as_deref(), &ext, &base64_data)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn extract_html_diagram(
    app: AppHandle,
    current_doc_path: Option<String>,
    title: String,
    html_content: String,
    png_base64: Option<String>,
) -> Result<ExtractedDiagram, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_extract_diagram(
            &root,
            current_doc_path.as_deref(),
            &title,
            &html_content,
            png_base64.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_diagram_source(
    app: AppHandle,
    current_doc_path: Option<String>,
    png_src: String,
    emde_param: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_read_diagram(&root, current_doc_path.as_deref(), &png_src, &emde_param)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn register_external_parent(state: &AppState, abs_path: &std::path::Path) {
    if let Some(parent) = abs_path.parent() {
        let clean_parent = canonical_clean(parent);
        let inserted = state
            .allowed_external_dirs
            .lock()
            .map(|mut guard| guard.insert(clean_parent))
            .unwrap_or(false);
        if inserted {
            invalidate_allowed_roots_cache(state);
        }
    }
}

const MAX_DROPPED_IMAGE_BYTES: u64 = 25 * 1024 * 1024; // 25 MiB

fn is_allowed_image_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif"
    )
}

#[tauri::command]
pub async fn read_external_file(app: AppHandle, abs_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(abs_path.trim());
        let state = app.state::<AppState>();
        if !is_external_path_authorized(&state, &p) {
            return Err("拒绝读取未授权的外部文件，请通过打开对话框或拖放打开".to_string());
        }
        if !p.is_file() {
            return Err(format!("文件不存在：{abs_path}"));
        }
        let clean = canonical_clean(&p);
        register_external_parent(&state, &clean);
        let bytes = std::fs::read(&clean).map_err(|e| format!("读取文件失败：{e}"))?;
        Ok(emde_core::fs::decode_text_bytes(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_external_file(
    app: AppHandle,
    abs_path: String,
    content: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(abs_path.trim());
        let state = app.state::<AppState>();
        if !is_external_path_authorized(&state, &p) {
            return Err("拒绝写入未授权的外部路径，请通过保存对话框选择目标路径".to_string());
        }
        emde_core::fs::atomic_write(&p, content.as_bytes())
            .map_err(|e| format!("写入文件失败：{e}"))?;
        let clean = canonical_clean(&p);
        register_external_parent(&state, &clean);
        Ok(emde_core::workspace::normalize_slashes(&clean))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn stat_external_file(app: AppHandle, abs_path: String) -> Result<FileStatInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(abs_path.trim());
        let state = app.state::<AppState>();
        if !is_external_path_authorized(&state, &p) {
            return Err("拒绝查询未授权的外部文件".to_string());
        }
        if !p.exists() {
            return Ok(FileStatInfo {
                exists: false,
                size: 0,
                mtime_ms: 0,
            });
        }
        let meta = std::fs::metadata(&p).map_err(|e| format!("读取文件属性失败：{e}"))?;
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Ok(FileStatInfo {
            exists: true,
            size: meta.len(),
            mtime_ms,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_external_pasted_asset(
    app: AppHandle,
    doc_abs_path: String,
    ext: String,
    base64_data: String,
) -> Result<SavedAsset, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let raw = PathBuf::from(doc_abs_path.trim());
        let state = app.state::<AppState>();
        if !is_external_path_authorized(&state, &raw) {
            return Err("拒绝向未授权的外部文档目录写入资源".to_string());
        }
        let p = canonicalize_for_auth(&raw);
        register_external_parent(&state, &p);
        core_save_ext_asset(&p, &ext, &base64_data).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_dropped_image(
    app: AppHandle,
    image_abs_path: String,
    current_doc_path: Option<String>,
    is_external_doc: bool,
) -> Result<SavedAsset, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let img_path = PathBuf::from(image_abs_path.trim());
        let state = app.state::<AppState>();
        if !is_external_path_authorized(&state, &img_path) {
            return Err("拒绝导入未授权路径的文件".to_string());
        }
        if !img_path.is_file() {
            return Err(format!("图片文件不存在：{image_abs_path}"));
        }
        let ext = img_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !is_allowed_image_ext(&ext) {
            return Err(format!("不支持的图片格式：.{ext}"));
        }
        let meta = std::fs::metadata(&img_path).map_err(|e| format!("读取图片属性失败：{e}"))?;
        if meta.len() > MAX_DROPPED_IMAGE_BYTES {
            return Err("图片大小超过 25 MiB 上限".to_string());
        }
        let bytes = std::fs::read(&img_path).map_err(|e| format!("读取图片失败：{e}"))?;
        if is_external_doc {
            let doc_path = current_doc_path
                .as_deref()
                .ok_or_else(|| "请先保存当前未命名文档后再插入图片".to_string())?;
            let raw_doc = PathBuf::from(doc_path);
            if !is_external_path_authorized(&state, &raw_doc) {
                return Err("拒绝向未授权的外部文档目录写入图片".to_string());
            }
            let clean_doc = canonical_clean(&raw_doc);
            register_external_parent(&state, &clean_doc);
            core_save_ext_asset_bytes(&clean_doc, &ext, &bytes).map_err(|e| e.to_string())
        } else {
            let root = current_root(&state)?;
            core_save_ws_asset_bytes(&root, current_doc_path.as_deref(), &ext, &bytes)
                .map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}
