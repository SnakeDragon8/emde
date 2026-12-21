use crate::commands::desktop::{canonical_clean, LaunchTarget, WindowGeometry};
use emde_code::clangd::ClangdClient;
use emde_code::project::{ensure_compile_database, ensure_shared_sysinc_dir, ProjectCompileInfo};
use emde_core::watcher::WorkspaceWatcher;
use emde_core::workspace::WorkspaceConfig;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};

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
    /// Launch paths received via CLI arguments or second-instance handoff before frontend boot completes.
    pub pending_launch_targets: Mutex<Vec<LaunchTarget>>,
    /// Parent directories of user-opened standalone external files allowed for `emde-asset://` & O(1) `#include` loading.
    pub allowed_external_dirs: Mutex<HashSet<PathBuf>>,
    /// Memoized application-level shared bare-metal `sysinc/` directory for standalone documents.
    pub shared_sysinc_dir: Mutex<Option<Option<String>>>,
    /// In-memory cache of last known non-maximized/current window bounds for trailing-edge background persistence.
    pub last_window_geometry: Mutex<Option<WindowGeometry>>,
    /// Monotonic generation counter for trailing-edge debounced geometry writes off the GUI thread.
    pub geom_save_seq: Arc<AtomicU64>,
}

/// Returns the memoized app-level shared bare-metal `sysinc/` directory (containing `stdint.h`,
/// `stdbool.h`, `stddef.h`, `string.h`, `limits.h`) for standalone documents without an open workspace.
pub fn ensure_shared_sysinc_cached(app: &AppHandle, state: &AppState) -> Vec<String> {
    if let Ok(guard) = state.shared_sysinc_dir.lock() {
        if let Some(ref cached) = *guard {
            return cached.iter().cloned().collect();
        }
    }
    let cache_root = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("emde-cache"));
    let resolved = ensure_shared_sysinc_dir(&cache_root.join("sysinc"))
        .map(|p| p.to_string_lossy().replace('\\', "/"));
    if let Ok(mut guard) = state.shared_sysinc_dir.lock() {
        *guard = Some(resolved.clone());
    }
    resolved.into_iter().collect()
}

/// Derives a safe parent directory for an opened standalone external document if (and only if)
/// that directory was previously authorized when the user opened/saved the external file.
pub fn authorized_external_doc_dir(state: &AppState, doc_path: Option<&str>) -> Option<PathBuf> {
    let raw = doc_path?.trim();
    if raw.is_empty() {
        return None;
    }
    let p = Path::new(raw);
    if !p.is_absolute() {
        return None;
    }
    let parent = p.parent()?;
    if !parent.is_dir() {
        return None;
    }
    let clean_parent = canonical_clean(parent);
    let allowed = state.allowed_external_dirs.lock().ok()?;
    allowed
        .iter()
        .any(|dir| clean_parent == *dir || clean_parent.starts_with(dir))
        .then_some(clean_parent)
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
    state
        .clangd
        .lock()
        .map(|g| g.as_ref().is_some_and(|c| c.is_alive()))
        .unwrap_or(false)
}

/// Strictly lazy `clangd` activation returning a lock-free `Arc<ClangdClient>` so concurrent
/// hover / definition / reference requests never serialize behind `state.clangd`'s mutex.
/// Automatically detects crashed/exited `clangd` processes and cleanly respawns them.
pub fn get_or_start_clangd(
    ws_root: &Path,
    compile_info: &ProjectCompileInfo,
    state: &AppState,
) -> Option<Arc<ClangdClient>> {
    if let Ok(mut guard) = state.clangd.lock() {
        if let Some(ref client) = *guard {
            if client.is_alive() {
                return Some(Arc::clone(client));
            }
            // Evict dead clangd so startup path respawns cleanly
            *guard = None;
        }
    }

    let cc_path = compile_info.compile_commands_path.as_ref()?;
    let _start_guard = state.clangd_start_lock.lock().ok()?;

    if let Ok(mut guard) = state.clangd.lock() {
        if let Some(ref client) = *guard {
            if client.is_alive() {
                return Some(Arc::clone(client));
            }
            *guard = None;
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
            if existing.is_alive() {
                return Some(Arc::clone(existing));
            }
        }
        *guard = Some(Arc::clone(&arc));
    }
    Some(arc)
}
