use crate::workspace::normalize_slashes;
use crate::{EmdeError, Result};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFsEvent {
    pub doc_paths: Vec<String>,
    pub source_paths: Vec<String>,
    pub config_changed: bool,
}

/// Debounced filesystem watcher monitoring the workspace & optional external `projectRoot`.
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
            ".git" | "node_modules" | "target" | "dist" | "Debug" | "Release" | "Objects"
        ) {
            return true;
        }
        prev_is_emde = name.as_ref() == ".emde";
    }
    false
}

fn is_source_ext(ext: &str) -> bool {
    matches!(
        ext,
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "inc" | "inl"
            | "s" | "asm" | "rs" | "py" | "uvprojx" | "ewp" | "ld" | "lds" | "sh" | "bash"
            | "json" | "jsonc" | "yaml" | "yml" | "toml" | "cmake" | "mk" | "mak" | "ini"
            | "cfg" | "conf" | "txt"
    )
}

impl WorkspaceWatcher {
    pub fn start<F>(
        workspace_root: PathBuf,
        extra_project_root: Option<PathBuf>,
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

        watcher
            .watch(&workspace_root, RecursiveMode::Recursive)
            .map_err(|e| EmdeError::Workspace(format!("Failed to watch workspace: {e}")))?;

        if let Some(ref extra) = extra_project_root {
            if extra.is_dir() && !extra.starts_with(&workspace_root) {
                let _ = watcher.watch(extra, RecursiveMode::Recursive);
            }
        }

        let ws_root_clone = workspace_root.clone();
        thread::spawn(move || {
            let debounce = Duration::from_millis(260);
            let mut pending_docs = BTreeSet::<String>::new();
            let mut pending_srcs = BTreeSet::<String>::new();
            let mut config_changed = false;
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
                            let rel = path
                                .strip_prefix(&ws_root_clone)
                                .map(normalize_slashes)
                                .unwrap_or_else(|_| normalize_slashes(&path));

                            if rel.ends_with(".emde/workspace.json")
                                || rel.ends_with("compile_commands.json")
                            {
                                config_changed = true;
                                last_evt = Some(Instant::now());
                                continue;
                            }

                            let ext = path
                                .extension()
                                .and_then(|e| e.to_str())
                                .map(|s| s.to_ascii_lowercase())
                                .unwrap_or_default();

                            if matches!(ext.as_str(), "md" | "markdown" | "mdown" | "mkdn" | "mkd" | "mdwn") {
                                pending_docs.insert(rel);
                                last_evt = Some(Instant::now());
                            } else if is_source_ext(&ext) || path.file_name().is_some_and(|n| n.eq_ignore_ascii_case("Makefile")) {
                                pending_srcs.insert(rel);
                                last_evt = Some(Instant::now());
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
                            || config_changed)
                    {
                        let evt = WorkspaceFsEvent {
                            doc_paths: pending_docs.iter().cloned().collect(),
                            source_paths: pending_srcs.iter().cloned().collect(),
                            config_changed,
                        };
                        pending_docs.clear();
                        pending_srcs.clear();
                        config_changed = false;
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
        assert!(!should_ignore_path(Path::new("/ws/src/cache/lru.c")));
        assert!(!should_ignore_path(Path::new("/ws/.emde/workspace.json")));
    }
}
