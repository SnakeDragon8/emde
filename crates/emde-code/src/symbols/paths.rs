use super::SymbolOrigin;
use emde_core::fs::normalize_path as strip_verbatim_prefix;
use std::fs;
use std::path::{Path, PathBuf};

/// Format a canonicalized / absolute file path into a clean display `rel_path`:
/// - Internal bare-metal shims under `.emde/cache/sysinc/` -> `sysinc/<subpath>`
/// - Real workspace/project source files -> workspace-relative path (no leading `./`)
/// - External toolchain headers inside `system_include_dirs` -> `toolchain/<subpath>`
pub fn format_symbol_rel_path(
    workspace_root: &Path,
    project_root: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
) -> String {
    format_symbol_rel_path_in_scope(
        Some(workspace_root),
        project_root,
        None,
        system_include_dirs,
        file_path,
    )
}

pub fn classify_symbol_path_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
) -> (SymbolOrigin, String) {
    let clean_file = strip_verbatim_prefix(file_path);
    let file_norm = clean_file.to_string_lossy().replace('\\', "/");

    // 1. Friendly display for EMDE's bare-metal sysinc shims (`.emde/cache/sysinc/stdint.h` -> `sysinc/stdint.h`)
    if let Some(ws) = workspace_root {
        let ws_sysinc = strip_verbatim_prefix(&ws.join(".emde").join("cache").join("sysinc"));
        if let Ok(sub) = clean_file.strip_prefix(&ws_sysinc) {
            let header = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
                .to_string();
            let origin = SymbolOrigin::Sysinc { header };
            let rel = origin.display_rel_path();
            return (origin, rel);
        }
    }
    if let Some((_, tail)) = file_norm.split_once("/.emde/cache/sysinc/") {
        let header = tail.trim_start_matches('/');
        if !header.is_empty() {
            let origin = SymbolOrigin::Sysinc {
                header: header.to_string(),
            };
            let rel = origin.display_rel_path();
            return (origin, rel);
        }
    }

    // 2. Normal workspace / project / standalone document-directory relative path
    if let Some(ws) = workspace_root {
        let clean_ws = strip_verbatim_prefix(ws);
        if let Ok(sub) = clean_file.strip_prefix(&clean_ws) {
            let rel = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            return (
                SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
                rel,
            );
        }
    }
    if let Some(proj) = project_root {
        let clean_proj = strip_verbatim_prefix(proj);
        if let Ok(sub) = clean_file.strip_prefix(&clean_proj) {
            let rel = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            return (
                SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
                rel,
            );
        }
    }
    if let Some(dir) = doc_dir {
        let clean_dir = strip_verbatim_prefix(dir);
        if let Ok(sub) = clean_file.strip_prefix(&clean_dir) {
            let rel = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            return (
                SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
                rel,
            );
        }
    }

    // 3. External configured toolchain / shared sysinc directory -> `sysinc/<subpath>` or `toolchain/<subpath>`
    for sys_dir in system_include_dirs {
        let sd = strip_verbatim_prefix(Path::new(sys_dir));
        let sd_canon = fs::canonicalize(&sd)
            .map(|p| strip_verbatim_prefix(&p))
            .unwrap_or(sd);
        if let Ok(sub) = clean_file.strip_prefix(&sd_canon) {
            let header = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
                .to_string();
            let origin = if sd_canon
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("sysinc"))
            {
                SymbolOrigin::Sysinc { header }
            } else {
                SymbolOrigin::Toolchain { header }
            };
            let rel = origin.display_rel_path();
            return (origin, rel);
        }
    }

    let rel = file_norm.trim_start_matches("./").to_string();
    (
        SymbolOrigin::WorkspaceFile {
            rel_path: rel.clone(),
        },
        rel,
    )
}

pub fn format_symbol_rel_path_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
) -> String {
    classify_symbol_path_in_scope(
        workspace_root,
        project_root,
        doc_dir,
        system_include_dirs,
        file_path,
    )
    .1
}

fn has_parent_dir_component(p: &Path) -> bool {
    p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Resolve a display `rel_path` (workspace file, `sysinc/<h>`, or `toolchain/<h>`) back to a
/// real file path on disk within allowed workspace/toolchain roots.
pub fn resolve_code_anchor_path(
    workspace_root: &Path,
    system_include_dirs: &[String],
    rel_path: &str,
) -> Option<PathBuf> {
    resolve_code_anchor_path_in_scope(
        Some(workspace_root),
        None,
        None,
        system_include_dirs,
        rel_path,
    )
}

/// Scope-aware variant supporting workspace, configured `project_root`, standalone `doc_dir`,
/// and `sysinc/` / `toolchain/` roots with strict canonical containment checks.
pub fn resolve_code_anchor_path_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    rel_path: &str,
) -> Option<PathBuf> {
    let norm = rel_path.trim().replace('\\', "/");
    if norm.is_empty() {
        return None;
    }
    if let Some(sub) = norm.strip_prefix("sysinc/") {
        let sub_path = Path::new(sub);
        if sub_path.is_absolute() || has_parent_dir_component(sub_path) {
            return None;
        }
        if let Some(ws) = workspace_root {
            let sys_root = ws.join(".emde").join("cache").join("sysinc");
            let cand = sys_root.join(sub_path);
            if cand.is_file() {
                if let Some(resolved) = emde_core::fs::resolve_within_roots(&[&sys_root], &cand) {
                    return Some(resolved);
                }
            }
        }
        for sys_dir in system_include_dirs {
            let sd = Path::new(sys_dir);
            if sd
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("sysinc"))
            {
                let cand = sd.join(sub_path);
                if cand.is_file() {
                    if let Some(resolved) = emde_core::fs::resolve_within_roots(&[sd], &cand) {
                        return Some(resolved);
                    }
                }
            }
        }
        return None;
    }
    if let Some(sub) = norm.strip_prefix("toolchain/") {
        let sub_path = Path::new(sub);
        if sub_path.is_absolute() || has_parent_dir_component(sub_path) {
            return None;
        }
        for sys_dir in system_include_dirs {
            let sd = Path::new(sys_dir);
            let cand = sd.join(sub_path);
            if cand.is_file() {
                if let Some(resolved) = emde_core::fs::resolve_within_roots(&[sd], &cand) {
                    return Some(resolved);
                }
            }
        }
        return None;
    }
    let rel_p = Path::new(&norm);
    if rel_p.is_absolute() || has_parent_dir_component(rel_p) {
        return None;
    }
    if let Some(ws) = workspace_root {
        let cand = ws.join(rel_p);
        if cand.is_file() {
            if let Some(resolved) = emde_core::fs::resolve_within_roots(&[ws], &cand) {
                return Some(resolved);
            }
        }
    }
    if let Some(proj) = project_root {
        let cand = proj.join(rel_p);
        if cand.is_file() {
            if let Some(resolved) = emde_core::fs::resolve_within_roots(&[proj], &cand) {
                return Some(resolved);
            }
        }
        if let Some(proj_name) = proj.file_name().and_then(|n| n.to_str()) {
            let prefix = format!("{proj_name}/");
            if let Some(stripped) = norm.strip_prefix(&prefix) {
                let cand2 = proj.join(stripped);
                if cand2.is_file() {
                    if let Some(resolved) = emde_core::fs::resolve_within_roots(&[proj], &cand2) {
                        return Some(resolved);
                    }
                }
            }
        }
    }
    if let Some(dir) = doc_dir {
        let cand = dir.join(rel_p);
        if cand.is_file() {
            if let Some(resolved) = emde_core::fs::resolve_within_roots(&[dir], &cand) {
                return Some(resolved);
            }
        }
    }
    None
}
