use emde_code::clangd::ClangdClient;
use emde_code::project::{ensure_compile_database, ProjectCompileInfo};
use emde_core::watcher::WorkspaceWatcher;
use emde_core::workspace::WorkspaceConfig;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Default)]
pub struct AppState {
    pub workspace_root: Mutex<Option<PathBuf>>,
    pub workspace_config: Mutex<WorkspaceConfig>,
    pub watcher: Mutex<Option<WorkspaceWatcher>>,
    pub compile_info: Mutex<Option<ProjectCompileInfo>>,
    /// Serializes cold compile-database generation so parallel first-paint IPCs don't stampede disk scans.
    pub compile_info_lock: Mutex<()>,
    pub clangd: Mutex<Option<Arc<ClangdClient>>>,
    /// Serializes cold `clangd` spawning without blocking concurrent LSP queries or workspace status probes.
    pub clangd_start_lock: Mutex<()>,
}

pub fn current_root(state: &AppState) -> Result<PathBuf, String> {
    let guard = state.workspace_root.lock().map_err(|e| e.to_string())?;
    guard
        .clone()
        .ok_or_else(|| "尚未打开工作区目录".to_string())
}

pub fn current_config(state: &AppState) -> WorkspaceConfig {
    state
        .workspace_config
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

pub fn resolve_project_root(ws_root: &Path, cfg: &WorkspaceConfig) -> Option<PathBuf> {
    cfg.project_root
        .as_deref()
        .map(|p| ws_root.join(p))
        .filter(|p| p.is_dir())
}

pub fn ensure_compile_info_cached(
    ws_root: &Path,
    cfg: &WorkspaceConfig,
    state: &AppState,
) -> ProjectCompileInfo {
    if let Ok(guard) = state.compile_info.lock() {
        if let Some(ref info) = *guard {
            return info.clone();
        }
    }
    let _build_guard = state.compile_info_lock.lock().ok();
    if let Ok(guard) = state.compile_info.lock() {
        if let Some(ref info) = *guard {
            return info.clone();
        }
    }
    let proj_root = resolve_project_root(ws_root, cfg);
    let code_cfg = cfg.code.as_ref();
    let info = ensure_compile_database(
        ws_root,
        proj_root.as_deref(),
        code_cfg.and_then(|c| c.compile_commands.as_deref()),
        code_cfg.and_then(|c| c.ide_project.as_deref()),
        code_cfg.map(|c| c.extra_args.as_slice()).unwrap_or(&[]),
    );
    let still_same_ws = state
        .workspace_root
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .as_deref()
        == Some(ws_root);
    if still_same_ws {
        if let Ok(mut guard) = state.compile_info.lock() {
            *guard = Some(info.clone());
        }
    }
    info
}

pub fn has_clangd(state: &AppState) -> bool {
    state.clangd.lock().map(|g| g.is_some()).unwrap_or(false)
}

/// Strictly lazy `clangd` activation returning a lock-free `Arc<ClangdClient>` so concurrent
/// hover / definition / reference requests never serialize behind `state.clangd`'s mutex.
/// ONLY invoked when caller explicitly passes `allow_clangd = true` (or requests references)
/// AND `compile_commands.json` exists AND `clangd` executable is installed.
pub fn get_or_start_clangd(
    ws_root: &Path,
    compile_info: &ProjectCompileInfo,
    state: &AppState,
) -> Option<Arc<ClangdClient>> {
    if let Ok(guard) = state.clangd.lock() {
        if let Some(ref client) = *guard {
            return Some(Arc::clone(client));
        }
    }

    let cc_path = compile_info.compile_commands_path.as_ref()?;
    let _start_guard = state.clangd_start_lock.lock().ok()?;

    if let Ok(guard) = state.clangd.lock() {
        if let Some(ref client) = *guard {
            return Some(Arc::clone(client));
        }
    }

    // Abort spawn if workspace switched while waiting on startup lock
    if state
        .workspace_root
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .as_deref()
        != Some(ws_root)
    {
        return None;
    }

    let cc_dir = Path::new(cc_path).parent().unwrap_or(ws_root);
    let client = ClangdClient::start(ws_root, cc_dir).ok()?;
    let arc = Arc::new(client);

    // Re-check workspace root so a stale clangd from a previous workspace never installs itself
    if state
        .workspace_root
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .as_deref()
        != Some(ws_root)
    {
        return None;
    }

    if let Ok(mut guard) = state.clangd.lock() {
        if let Some(ref existing) = *guard {
            return Some(Arc::clone(existing));
        }
        *guard = Some(Arc::clone(&arc));
    }
    Some(arc)
}
