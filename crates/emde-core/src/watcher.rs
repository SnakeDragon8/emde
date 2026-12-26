use crate::fs::{canonical_normalized, normalize_path, normalize_slashes, path_starts_with_norm};
use crate::{EmdeError, Result};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsEvent {
    pub doc_paths: Vec<String>,
    pub source_paths: Vec<String>,
    #[serde(default)]
    pub hardware_paths: Vec<String>,
    #[serde(default)]
    pub sidecar_paths: Vec<String>,
    pub config_changed: bool,
    #[serde(default)]
    pub compile_commands_changed: bool,
    #[serde(default)]
    pub ide_project_changed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WatchedDomain {
    Config,
    CompileCommands,
    IdeProject,
    Sidecar,
    Hardware,
    Doc,
    Source,
    Ignore,
}

/// Debounced filesystem watcher monitoring the workspace & optional external `projectRoot` / `svdPaths` dirs.
/// Drops cleanly when replaced or on app exit.
pub struct WorkspaceWatcher {
    _watcher: RecommendedWatcher,
    stop_tx: Option<mpsc::Sender<()>>,
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

fn should_ignore_path(path: &Path) -> bool {
    let mut prev_is_emde = false;
    for comp in path.components() {
        let name = comp.as_os_str().to_string_lossy();
        if prev_is_emde && matches!(name.as_ref(), "cache" | "history") {
            return true;
        }
        if matches!(
            name.as_ref(),
            ".git"
                | "node_modules"
                | "target"
                | "dist"
                | "build"
                | "Debug"
                | "Release"
                | "Objects"
                | "Listings"
                | "CMakeFiles"
        ) || name.starts_with("cmake-build-")
        {
            return true;
        }
        prev_is_emde = name.as_ref() == ".emde";
    }
    // Ignore atomic-write temporary files
    if let Some(fname) = path.file_name().and_then(|n| n.to_str()) {
        if fname.starts_with('.') && fname.ends_with(".tmp") {
            return true;
        }
    }
    false
}

fn is_source_ext(ext: &str) -> bool {
    matches!(
        ext,
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "inc" | "inl"
            | "s" | "asm" | "rs" | "py" | "ld" | "lds" | "sct" | "icf" | "sh" | "bash"
            | "json" | "jsonc" | "yaml" | "yml" | "toml" | "cmake" | "mk" | "mak" | "ini"
            | "cfg" | "conf" | "txt" | "dts" | "dtsi" | "v" | "sv" | "svh" | "vh" | "vhd" | "vhdl"
    )
}

fn is_hardware_ext(ext: &str) -> bool {
    matches!(
        ext,
        "svd" | "bin" | "hex" | "ihex" | "epro" | "epro2" | "enet" | "pdf" | "vcd" | "map" | "elf"
    )
}

fn classify_watched_path(rel_slash: &str, path: &Path) -> WatchedDomain {
    let lower_rel = rel_slash.to_ascii_lowercase();
    if lower_rel.ends_with(".emde/workspace.json") {
        return WatchedDomain::Config;
    }
    if lower_rel.ends_with("/compile_commands.json") || lower_rel == "compile_commands.json" {
        return WatchedDomain::CompileCommands;
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    if matches!(ext.as_str(), "uvprojx" | "ewp") {
        return WatchedDomain::IdeProject;
    }
    if lower_rel.ends_with(".emde.ann.json")
        || lower_rel.ends_with(".emde.html")
        || lower_rel.contains(".emde/annotations/")
        || lower_rel.contains(".emde/diagrams/")
    {
        return WatchedDomain::Sidecar;
    }
    if is_hardware_ext(&ext) {
        return WatchedDomain::Hardware;
    }
    if matches!(
        ext.as_str(),
        "md" | "markdown" | "mdown" | "mkdn" | "mkd" | "mdwn"
    ) {
        return WatchedDomain::Doc;
    }
    if is_source_ext(&ext)
        || path
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("Makefile") || n.eq_ignore_ascii_case("Kconfig"))
    {
        return WatchedDomain::Source;
    }
    WatchedDomain::Ignore
}

fn relative_to_workspace_slash(ws_root_canon: &Path, path: &Path) -> String {
    let norm = normalize_path(path);
    if let Ok(sub) = norm.strip_prefix(ws_root_canon) {
        return sub.to_string_lossy().replace('\\', "/");
    }
    if path_starts_with_norm(&norm, ws_root_canon) {
        let full = norm.to_string_lossy().replace('\\', "/");
        let root = ws_root_canon.to_string_lossy().replace('\\', "/");
        let trimmed_root = root.trim_end_matches('/');
        if full.len() > trimmed_root.len() {
            return full[trimmed_root.len()..]
                .trim_start_matches('/')
                .to_string();
        }
    }
    normalize_slashes(&norm)
}

impl WorkspaceWatcher {
    pub fn start<F>(
        workspace_root: PathBuf,
        extra_watch_dirs: Vec<PathBuf>,
        on_event: F,
    ) -> Result<Self>
    where
        F: Fn(WorkspaceFsEvent) + Send + 'static,
    {
        let (raw_tx, raw_rx) = mpsc::channel::<std::result::Result<Event, notify::Error>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();

        let mut watcher = RecommendedWatcher::new(
            move |res| {
                let _ = raw_tx.send(res);
            },
            Config::default(),
        )
        .map_err(|e| EmdeError::Workspace(format!("Failed to start fs watcher: {e}")))?;

        let ws_canon = canonical_normalized(&workspace_root);
        watcher
            .watch(&ws_canon, RecursiveMode::Recursive)
            .map_err(|e| EmdeError::Workspace(format!("Failed to watch workspace: {e}")))?;

        let mut watched_roots = vec![ws_canon.clone()];
        for extra in extra_watch_dirs {
            if !extra.is_dir() {
                continue;
            }
            let extra_canon = canonical_normalized(&extra);
            if watched_roots
                .iter()
                .any(|existing| path_starts_with_norm(&extra_canon, existing))
            {
                continue;
            }
            if watcher.watch(&extra_canon, RecursiveMode::Recursive).is_ok() {
                watched_roots.push(extra_canon);
            }
        }

        let ws_root_clone = ws_canon;
        thread::spawn(move || {
            let debounce = Duration::from_millis(260);
            let mut pending_docs = BTreeSet::<String>::new();
            let mut pending_srcs = BTreeSet::<String>::new();
            let mut pending_hw = BTreeSet::<String>::new();
            let mut pending_sidecar = BTreeSet::<String>::new();
            let mut config_changed = false;
            let mut compile_commands_changed = false;
            let mut ide_project_changed = false;
            let mut last_evt: Option<Instant> = None;

            loop {
                if stop_rx.try_recv().is_ok() {
                    break;
                }

                match raw_rx.recv_timeout(Duration::from_millis(120)) {
                    Ok(Ok(event)) => {
                        if !matches!(
                            event.kind,
                            EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
                        ) {
                            continue;
                        }
                        for path in event.paths {
                            if should_ignore_path(&path) {
                                continue;
                            }
                            let rel = relative_to_workspace_slash(&ws_root_clone, &path);
                            match classify_watched_path(&rel, &path) {
                                WatchedDomain::Config => {
                                    config_changed = true;
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::CompileCommands => {
                                    compile_commands_changed = true;
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::IdeProject => {
                                    ide_project_changed = true;
                                    pending_srcs.insert(rel);
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::Sidecar => {
                                    pending_sidecar.insert(rel);
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::Hardware => {
                                    pending_hw.insert(rel);
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::Doc => {
                                    pending_docs.insert(rel);
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::Source => {
                                    pending_srcs.insert(rel);
                                    last_evt = Some(Instant::now());
                                }
                                WatchedDomain::Ignore => {}
                            }
                        }
                    }
                    Ok(Err(_)) => {}
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }

                if let Some(ts) = last_evt {
                    if ts.elapsed() >= debounce
                        && (!pending_docs.is_empty()
                            || !pending_srcs.is_empty()
                            || !pending_hw.is_empty()
                            || !pending_sidecar.is_empty()
                            || config_changed
                            || compile_commands_changed
                            || ide_project_changed)
                    {
                        let evt = WorkspaceFsEvent {
                            doc_paths: pending_docs.iter().cloned().collect(),
                            source_paths: pending_srcs.iter().cloned().collect(),
                            hardware_paths: pending_hw.iter().cloned().collect(),
                            sidecar_paths: pending_sidecar.iter().cloned().collect(),
                            config_changed,
                            compile_commands_changed,
                            ide_project_changed,
                        };
                        pending_docs.clear();
                        pending_srcs.clear();
                        pending_hw.clear();
                        pending_sidecar.clear();
                        config_changed = false;
                        compile_commands_changed = false;
                        ide_project_changed = false;
                        last_evt = None;
                        on_event(evt);
                    }
                }
            }
        });

        Ok(Self {
            _watcher: watcher,
            stop_tx: Some(stop_tx),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_emde_cache_but_keeps_user_cache_source_dirs() {
        assert!(should_ignore_path(Path::new("/ws/.emde/cache/compile_commands.json")));
        assert!(should_ignore_path(Path::new("/ws/.emde/history/snap.json")));
        assert!(should_ignore_path(Path::new("/ws/.git/HEAD")));
        assert!(should_ignore_path(Path::new("/ws/build/app.o")));
        assert!(should_ignore_path(Path::new("/ws/cmake-build-debug/CMakeFiles/a.o")));
        assert!(should_ignore_path(Path::new("/ws/MDK-ARM/Listings/app.lst")));
        assert!(should_ignore_path(Path::new("/ws/docs/.notes.md.123.1.tmp")));
        assert!(!should_ignore_path(Path::new("/ws/src/cache/lru.c")));
        assert!(!should_ignore_path(Path::new("/ws/.emde/workspace.json")));
    }

    #[test]
    fn classifies_domains_for_docs_code_hardware_sidecar_and_ide_projects() {
        assert_eq!(
            classify_watched_path("docs/uart.md", Path::new("docs/uart.md")),
            WatchedDomain::Doc
        );
        assert_eq!(
            classify_watched_path("firmware/Core/Src/uart.c", Path::new("firmware/Core/Src/uart.c")),
            WatchedDomain::Source
        );
        assert_eq!(
            classify_watched_path("firmware/MDK-ARM/demo.uvprojx", Path::new("firmware/MDK-ARM/demo.uvprojx")),
            WatchedDomain::IdeProject
        );
        assert_eq!(
            classify_watched_path("firmware/CMSIS/STM32F407.svd", Path::new("firmware/CMSIS/STM32F407.svd")),
            WatchedDomain::Hardware
        );
        assert_eq!(
            classify_watched_path(".emde/annotations/power.emde.ann.json", Path::new(".emde/annotations/power.emde.ann.json")),
            WatchedDomain::Sidecar
        );
        assert_eq!(
            classify_watched_path(".emde/workspace.json", Path::new(".emde/workspace.json")),
            WatchedDomain::Config
        );
        assert_eq!(
            classify_watched_path("compile_commands.json", Path::new("compile_commands.json")),
            WatchedDomain::CompileCommands
        );
    }
}
