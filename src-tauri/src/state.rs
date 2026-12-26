use crate::commands::desktop::{LaunchTarget, WindowGeometry};
use emde_code::clangd::ClangdClient;
use emde_code::project::{ensure_compile_database, ensure_shared_sysinc_dir, ProjectCompileInfo};
use emde_core::fs::{canonical_normalized, path_starts_with_norm};
use emde_core::watcher::WorkspaceWatcher;
use emde_core::workspace::WorkspaceConfig;
use emde_hw::svd::SvdRegistry;
use emde_hw::{HwEngineStatus, SvdIndexState};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use tauri::{AppHandle, Manager};

/// Bounded binary source handle store supporting Phase 3 >64 KB Hex/SVD/VCD raw-byte slicing
/// without inflating JSON IPC payloads.
pub struct BinaryBufferEntry {
    pub path: PathBuf,
    pub size: u64,
    pub last_used: u64,
}

#[derive(Default)]
pub struct BinaryBufferStore {
    next_id: u64,
    tick: u64,
    entries: HashMap<String, BinaryBufferEntry>,
}

const MAX_BINARY_HANDLES: usize = 32;

impl BinaryBufferStore {
    pub fn open(&mut self, path: PathBuf, size: u64) -> String {
        self.tick += 1;
        if let Some((existing_id, entry)) = self
            .entries
            .iter_mut()
            .find(|(_, e)| emde_core::fs::paths_equal_norm(&e.path, &path))
        {
            entry.size = size;
            entry.last_used = self.tick;
            return existing_id.clone();
        }
        if self.entries.len() >= MAX_BINARY_HANDLES {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.next_id += 1;
        let id = format!("bin-{}", self.next_id);
        self.entries.insert(
            id.clone(),
            BinaryBufferEntry {
                path,
                size,
                last_used: self.tick,
            },
        );
        id
    }

    pub fn get(&mut self, handle: &str) -> Option<(PathBuf, u64)> {
        self.tick += 1;
        let entry = self.entries.get_mut(handle)?;
        entry.last_used = self.tick;
        Some((entry.path.clone(), entry.size))
    }

    pub fn close(&mut self, handle: &str) -> bool {
        self.entries.remove(handle).is_some()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

#[derive(Default)]
pub struct AppState {
    pub workspace_root: Mutex<Option<PathBuf>>,
    pub workspace_config: Mutex<WorkspaceConfig>,
    /// Monotonic workspace generation epoch incremented on every workspace activation so stale
    /// async background workers (Watcher, compile_info, clangd, future SVD indexer) never commit.
    pub workspace_epoch: AtomicU64,
    pub watcher: Mutex<Option<WorkspaceWatcher>>,
    /// Normalized workspace/project roots currently registered with `emde_code::cache::register_watched_root`.
    pub watched_code_roots: Mutex<Vec<PathBuf>>,
    pub compile_info: Mutex<Option<Arc<ProjectCompileInfo>>>,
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
    /// Single background channel worker debouncing window move/resize writes without thread storms.
    pub geom_save_tx: Mutex<Option<mpsc::Sender<(u64, WindowGeometry)>>>,
    /// Bounded open binary file handles for zero-JSON-overhead Phase 3 raw-byte slicing.
    pub binary_buffers: Mutex<BinaryBufferStore>,
    /// Phase 3 hardware engine readiness slot (SVD / EDA status).
    pub hw_status: Mutex<Option<HwEngineStatus>>,
    /// Phase 3 reserved SVD peripheral/register index slot gated by `workspace_epoch`.
    pub svd_index: Mutex<SvdIndexState>,
    /// Phase 3.2 full multi-chip CMSIS-SVD register registry gated by `workspace_epoch` (`RwLock`
    /// so read-heavy hover/chip-list paths never serialize behind slow XML parsing).
    pub svd_registry: RwLock<SvdRegistry>,
    /// Serializes cold SVD discovery & XML parsing outside `svd_registry.write()`.
    pub svd_load_lock: Mutex<()>,
}

#[inline]
pub fn current_epoch(state: &AppState) -> u64 {
    state.workspace_epoch.load(Ordering::Acquire)
}

#[inline]
pub fn bump_epoch(state: &AppState) -> u64 {
    state.workspace_epoch.fetch_add(1, Ordering::AcqRel) + 1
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
        .map(|p| emde_core::fs::normalize_slashes(&p));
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
    let clean_parent = canonical_normalized(parent);
    let allowed = state.allowed_external_dirs.lock().ok()?;
    allowed
        .iter()
        .any(|dir| path_starts_with_norm(&clean_parent, dir))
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
        .map(|p| canonical_normalized(&p))
}

/// Collect all external directories that should be watched alongside `workspace_root`
/// (configured `projectRoot` and parent directories of any external `hardware.svdPaths`).
pub fn resolve_extra_watch_dirs(ws_root: &Path, cfg: &WorkspaceConfig) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let ws_canon = canonical_normalized(ws_root);
    let mut push_dir = |cand: PathBuf| {
        if !cand.is_dir() {
            return;
        }
        let canon = canonical_normalized(&cand);
        if path_starts_with_norm(&canon, &ws_canon) {
            return;
        }
        if !dirs.iter().any(|d: &PathBuf| path_starts_with_norm(&canon, d)) {
            dirs.push(canon);
        }
    };
    if let Some(proj) = resolve_project_root(ws_root, cfg) {
        push_dir(proj);
    }
    if let Some(ref hw) = cfg.hardware {
        for svd in &hw.svd_paths {
            let p = Path::new(svd);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                ws_root.join(p)
            };
            if let Some(parent) = full.parent() {
                push_dir(parent.to_path_buf());
            }
        }
    }
    dirs
}

/// Collect all authorized filesystem roots for asset/binary reading:
/// `workspace_root`, `projectRoot`, `hardware.datasheetsDir`, `hardware.edaProjects`/`svdPaths`
/// parent dirs, and explicitly authorized standalone external file parent directories.
pub fn collect_allowed_roots(state: &AppState) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push_unique = |dir: PathBuf| {
        let canon = canonical_normalized(&dir);
        if !roots.iter().any(|r: &PathBuf| emde_core::fs::paths_equal_norm(r, &canon)) {
            roots.push(canon);
        }
    };
    if let Ok(ws_root) = current_root(state) {
        let cfg = current_config(state);
        push_unique(ws_root.clone());
        if let Some(proj) = resolve_project_root(&ws_root, &cfg) {
            push_unique(proj);
        }
        if let Some(ref hw) = cfg.hardware {
            if let Some(ref ds) = hw.datasheets_dir {
                let p = Path::new(ds);
                let full = if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    ws_root.join(p)
                };
                if full.is_dir() {
                    push_unique(full);
                }
            }
            for rel in hw.svd_paths.iter().chain(hw.eda_projects.iter()).chain(hw.netlists.iter()) {
                let p = Path::new(rel);
                let full = if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    ws_root.join(p)
                };
                if let Some(parent) = full.parent() {
                    if parent.is_dir() {
                        push_unique(parent.to_path_buf());
                    }
                }
            }
        }
    }
    if let Ok(allowed) = state.allowed_external_dirs.lock() {
        for dir in allowed.iter() {
            push_unique(dir.clone());
        }
    }
    roots
}

pub fn ensure_compile_info_cached(
    ws_root: &Path,
    cfg: &WorkspaceConfig,
    state: &AppState,
) -> Arc<ProjectCompileInfo> {
    let epoch = current_epoch(state);
    if let Ok(guard) = state.compile_info.lock() {
        if let Some(ref info) = *guard {
            return Arc::clone(info);
        }
    }
    let _build_guard = state.compile_info_lock.lock().ok();
    if current_epoch(state) != epoch {
        return Arc::new(ProjectCompileInfo::default());
    }
    if let Ok(guard) = state.compile_info.lock() {
        if let Some(ref info) = *guard {
            return Arc::clone(info);
        }
    }
    let proj_root = resolve_project_root(ws_root, cfg);
    let code_cfg = cfg.code.as_ref();
    let mut info = ensure_compile_database(
        ws_root,
        proj_root.as_deref(),
        code_cfg.and_then(|c| c.compile_commands.as_deref()),
        code_cfg.and_then(|c| c.ide_project.as_deref()),
        code_cfg.map(|c| c.extra_args.as_slice()).unwrap_or(&[]),
    );
    info.default_headers = code_cfg
        .map(|c| c.default_headers.clone())
        .unwrap_or_default();
    info.exclude_dirs = code_cfg
        .map(|c| c.exclude_dirs.clone())
        .unwrap_or_default();
    info.virtual_default_headers = code_cfg.and_then(|c| c.virtual_default_headers);
    let shared = Arc::new(info);
    if current_epoch(state) == epoch {
        if let Ok(mut guard) = state.compile_info.lock() {
            *guard = Some(Arc::clone(&shared));
        }
    }
    shared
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
    let epoch = current_epoch(state);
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

    if current_epoch(state) != epoch {
        return None;
    }

    if let Ok(mut guard) = state.clangd.lock() {
        if let Some(ref client) = *guard {
            if client.is_alive() {
                return Some(Arc::clone(client));
            }
            *guard = None;
        }
    }

    let cc_dir = Path::new(cc_path).parent().unwrap_or(ws_root);
    let client = ClangdClient::start(ws_root, cc_dir).ok()?;
    let arc = Arc::new(client);

    // Re-check workspace epoch so a stale clangd from a previous workspace never installs itself
    if current_epoch(state) != epoch {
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
