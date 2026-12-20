use crate::state::{current_config, current_root, resolve_project_root, AppState};
use emde_code::cache::invalidate_workspace;
use emde_core::diagram::{
    extract_html_diagram as core_extract_diagram, read_diagram_source as core_read_diagram,
    ExtractedDiagram,
};
use emde_core::fs::{
    create_workspace_dir as core_create_dir, delete_workspace_entry as core_delete_entry,
    list_workspace_tree as core_list_tree, read_text_file,
    rename_workspace_entry as core_rename_entry, resolve_within_workspace,
    save_pasted_asset as core_save_asset, stat_workspace_file as core_stat_file, write_text_file,
    FileStatInfo, SavedAsset, TreeNode,
};
use emde_core::history::record_snapshot;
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
    lower.ends_with(".md") || lower.ends_with(".markdown")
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
    let extra_proj = resolve_project_root(&ws_root, &discovery.config);

    let prev_root = state.workspace_root.lock().ok().and_then(|g| g.clone());
    let prev_cfg = current_config(state);
    if let Some(ref prev) = prev_root {
        invalidate_workspace(prev);
        if let Some(prev_proj) = resolve_project_root(prev, &prev_cfg) {
            invalidate_workspace(&prev_proj);
        }
    }
    invalidate_workspace(&ws_root);
    if let Some(ref proj) = extra_proj {
        invalidate_workspace(proj);
    }

    {
        let mut guard = state.workspace_root.lock().map_err(|e| e.to_string())?;
        *guard = Some(ws_root.clone());
    }
    {
        let mut guard = state.workspace_config.lock().map_err(|e| e.to_string())?;
        *guard = discovery.config.clone();
    }
    // Reset cached compile database, clangd, and previous watcher on workspace switch (strict cold-start!)
    if let Ok(mut g) = state.compile_info.lock() {
        *g = None;
    }
    if let Ok(mut g) = state.clangd.lock() {
        *g = None;
    }
    if let Ok(mut w_guard) = state.watcher.lock() {
        *w_guard = None;
    }

    // Start debounced filesystem watcher off the critical boot path so slow OS recursive watch
    // registration never delays initial workspace opening and first document paint.
    let app_bg = app.clone();
    let ws_root_bg = ws_root.clone();
    std::thread::spawn(move || {
        let app_emit = app_bg.clone();
        let ws_root_cb = ws_root_bg.clone();
        let extra_proj_cb = extra_proj.clone();
        let started = WorkspaceWatcher::start(ws_root_bg.clone(), extra_proj, move |ev| {
            invalidate_workspace(&ws_root_cb);
            if let Some(ref proj) = extra_proj_cb {
                invalidate_workspace(proj);
            }
            let _ = app_emit.emit("emde:fs-change", ev);
        })
        .ok();
        if let Some(watcher) = started {
            let st = app_bg.state::<AppState>();
            let still_same = st
                .workspace_root
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .as_deref()
                == Some(ws_root_bg.as_path());
            if still_same {
                if let Ok(mut w_guard) = st.watcher.lock() {
                    *w_guard = Some(watcher);
                }
            }
        }
    });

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
#[tauri::command]
pub async fn open_workspace_bundle(
    path: String,
    tab_paths: Vec<String>,
    fallback_if_empty: Option<bool>,
    app: AppHandle,
) -> Result<WorkspaceBundle, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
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
                .position(|rel| *rel == "uart_design.md" || rel.ends_with("/uart_design.md"))
            {
                if pos > 0 {
                    let demo = markdown.remove(pos);
                    markdown.insert(0, demo);
                }
            }
            for rel in markdown {
                if let Ok(content) = read_text_file(&ws_root, rel) {
                    files.insert(rel.clone(), content);
                    break;
                }
            }
        }

        Ok(WorkspaceBundle {
            discovery,
            tree,
            files,
        })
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
        // Capture previous disk content into local history before overwriting when content changed
        if let Ok(prev) = read_text_file(&root, &path) {
            if prev != content {
                let _ = record_snapshot(&root, &path, &prev, "save");
            }
        }
        write_text_file(&root, &path, &content).map_err(|e| e.to_string())?;
        let _ = record_snapshot(&root, &path, &content, "save");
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
        core_rename_entry(&root, &old_rel_path, &new_rel_path).map_err(|e| e.to_string())?;
        invalidate_workspace(&root);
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
        core_delete_entry(&root, &rel_path).map_err(|e| e.to_string())?;
        invalidate_workspace(&root);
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
