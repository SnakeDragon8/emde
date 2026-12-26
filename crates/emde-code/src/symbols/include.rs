use super::{
    build_context_lines, classify_symbol_path_in_scope, peek, resolve_code_anchor_path_in_scope,
    SymbolLocation, SymbolPeekInfo,
};
use crate::cache::{get_or_load_file, relative_slash_path, scan_project_files, CachedFile};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Parses an `#include` lookup target (`"motor_ctrl.h"` or `<stdint.h>`).
/// Returns `(header_path, is_system_angle_brackets)`.
pub fn parse_include_symbol_name(symbol_name: &str) -> Option<(&str, bool)> {
    let trimmed = symbol_name.trim();
    if trimmed.len() < 3 {
        return None;
    }
    if let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let path = inner.trim();
        if !path.is_empty() {
            return Some((path, false));
        }
    } else if let Some(inner) = trimmed.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        let path = inner.trim();
        if !path.is_empty() {
            return Some((path, true));
        }
    }
    None
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    emde_core::fs::normalize_path(path)
}

fn extract_file_doc_comment(source: &str) -> Option<String> {
    let mut in_block_comment = false;
    for line in source.lines().take(12) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if in_block_comment {
            let ends = trimmed.ends_with("*/");
            if let Some(doc) = peek::clean_comment_line(trimmed) {
                return Some(doc);
            }
            if ends {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("//") {
            if let Some(doc) = peek::clean_comment_line(trimmed) {
                return Some(doc);
            }
            continue;
        }
        if trimmed.starts_with("/*") {
            let ends = trimmed.ends_with("*/") && trimmed.len() >= 4;
            if let Some(doc) = peek::clean_comment_line(trimmed) {
                return Some(doc);
            }
            if !ends {
                in_block_comment = true;
            }
            continue;
        }
        break;
    }
    None
}

/// Builds a unified `(SymbolLocation, SymbolPeekInfo)` pair for a resolved `#include` header file.
pub fn build_header_lookup_result(
    workspace_root: &Path,
    project_root: Option<&Path>,
    file_path: &Path,
    raw_include: &str,
    content: &str,
    engine: &str,
) -> (SymbolLocation, SymbolPeekInfo) {
    build_header_lookup_result_with_sysinc(
        workspace_root,
        project_root,
        &[],
        file_path,
        raw_include,
        content,
        engine,
    )
}

pub fn build_header_lookup_result_with_sysinc(
    workspace_root: &Path,
    project_root: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
    raw_include: &str,
    content: &str,
    engine: &str,
) -> (SymbolLocation, SymbolPeekInfo) {
    build_header_lookup_result_in_scope(
        Some(workspace_root),
        project_root,
        None,
        system_include_dirs,
        file_path,
        raw_include,
        content,
        engine,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_header_lookup_result_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
    raw_include: &str,
    content: &str,
    engine: &str,
) -> (SymbolLocation, SymbolPeekInfo) {
    let clean_file = strip_verbatim_prefix(file_path);
    let (origin, rel) = classify_symbol_path_in_scope(
        workspace_root,
        project_root,
        doc_dir,
        system_include_dirs,
        &clean_file,
    );
    let file_path_str = clean_file.to_string_lossy().replace('\\', "/");
    let basename = clean_file
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| rel.clone());
    let line_count = content.lines().count().max(1);
    let doc_comment = extract_file_doc_comment(content);

    let location = SymbolLocation {
        name: basename,
        kind: "header".to_string(),
        origin,
        file_path: file_path_str,
        rel_path: rel.clone(),
        start_line: 1,
        end_line: 1,
        signature: format!("#include {raw_include}"),
        context_lines: build_context_lines(content, 1, 1, 500),
        source_engine: engine.to_string(),
        language: None,
    };
    let peek = SymbolPeekInfo {
        kind: "header".to_string(),
        signature: rel,
        scope_label: Some("#include".to_string()),
        meta_right: Some(format!("{line_count} 行")),
        meta_tone: Some("muted".to_string()),
        sub_type: None,
        doc_comment,
        ..Default::default()
    };
    (location, peek)
}

fn shared_dir_prefix_score(a: &str, b: &str) -> usize {
    let a_parts: Vec<&str> = a.split('/').collect();
    let b_parts: Vec<&str> = b.split('/').collect();
    let max_dir = a_parts
        .len()
        .saturating_sub(1)
        .min(b_parts.len().saturating_sub(1));
    let mut score = 0;
    for i in 0..max_dir {
        if a_parts[i].eq_ignore_ascii_case(b_parts[i]) {
            score += 1;
        } else {
            break;
        }
    }
    score
}

/// Resolves a C/C++ `#include` header file across the current file's directory,
/// configured project `include_dirs`, project/workspace roots, and cached workspace files.
pub fn find_include_in_project(
    workspace_root: &Path,
    project_root: Option<&Path>,
    include_dirs: &[String],
    current_rel_path: Option<&str>,
    header_path: &str,
    raw_include: &str,
) -> Option<(SymbolLocation, SymbolPeekInfo)> {
    find_include_in_project_with_sysinc(
        workspace_root,
        project_root,
        include_dirs,
        &[],
        current_rel_path,
        header_path,
        raw_include,
    )
}

/// Resolves a C/C++ `#include` header file across the current file's directory,
/// configured `include_dirs` (`-I`), `system_include_dirs` (`-isystem` / real toolchain / sysinc),
/// project/workspace roots, and cached workspace files.
pub fn find_include_in_project_with_sysinc(
    workspace_root: &Path,
    project_root: Option<&Path>,
    include_dirs: &[String],
    system_include_dirs: &[String],
    current_rel_path: Option<&str>,
    header_path: &str,
    raw_include: &str,
) -> Option<(SymbolLocation, SymbolPeekInfo)> {
    find_include_in_scope(
        Some(workspace_root),
        project_root,
        None,
        include_dirs,
        system_include_dirs,
        current_rel_path,
        header_path,
        raw_include,
    )
}

/// Scope-aware `#include` resolution:
/// - Workspace mode: current file dir -> `-I` -> `-isystem` -> project/workspace root -> cached workspace files.
/// - StandaloneDocument mode (`workspace_root: None`): O(1) explicit probes under `doc_dir` (and direct `inc`/`include`)
///   + shared `system_include_dirs` (`sysinc/stdint.h`, etc.), with ZERO recursive directory scanning.
#[allow(clippy::too_many_arguments)]
pub fn find_include_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    include_dirs: &[String],
    system_include_dirs: &[String],
    current_rel_path: Option<&str>,
    header_path: &str,
    raw_include: &str,
) -> Option<(SymbolLocation, SymbolPeekInfo)> {
    let norm = header_path
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();
    if norm.is_empty() {
        return None;
    }

    let ws_canon = workspace_root.and_then(|w| fs::canonicalize(w).ok());
    let proj_canon = project_root.and_then(|p| fs::canonicalize(p).ok());
    let doc_dir_canon = doc_dir.and_then(|d| fs::canonicalize(d).ok());
    let base_for_rel = project_root.or(workspace_root);
    let allowed_extra_roots: Vec<PathBuf> = include_dirs
        .iter()
        .chain(system_include_dirs.iter())
        .filter_map(|d| {
            let p = Path::new(d);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                base_for_rel?.join(p)
            };
            fs::canonicalize(full).ok()
        })
        .collect();

    let try_load = |cand: &Path| -> Option<(SymbolLocation, SymbolPeekInfo)> {
        if !cand.is_file() {
            return None;
        }
        let canon = fs::canonicalize(cand).ok()?;
        let allowed = ws_canon.as_ref().is_some_and(|w| canon.starts_with(w))
            || proj_canon.as_ref().is_some_and(|p| canon.starts_with(p))
            || doc_dir_canon.as_ref().is_some_and(|d| canon.starts_with(d))
            || allowed_extra_roots.iter().any(|r| canon.starts_with(r));
        if !allowed {
            return None;
        }
        let clean = strip_verbatim_prefix(&canon);
        let cached = get_or_load_file(&clean)?;
        Some(build_header_lookup_result_in_scope(
            workspace_root,
            project_root,
            doc_dir,
            system_include_dirs,
            &clean,
            raw_include,
            &cached.content,
            "tree-sitter",
        ))
    };

    // 1. Sibling / relative to current source file directory (including standard embedded
    //    `../Inc`, `../inc`, `../include` companion header directories) or standalone `doc_dir` (O(1) probes)
    if let Some(cur_rel) = current_rel_path {
        let cur_path = resolve_code_anchor_path_in_scope(
            workspace_root,
            project_root,
            doc_dir,
            system_include_dirs,
            cur_rel,
        );
        if let Some(parent) = cur_path.as_deref().and_then(Path::parent) {
            if let Some(hit) = try_load(&parent.join(&norm)) {
                return Some(hit);
            }
            for sub in ["Inc", "inc", "include", "Include"] {
                if let Some(hit) = try_load(&parent.join(sub).join(&norm)) {
                    return Some(hit);
                }
            }
            if let Some(grandparent) = parent.parent() {
                for sub in ["Inc", "inc", "include", "Include"] {
                    if let Some(hit) = try_load(&grandparent.join(sub).join(&norm)) {
                        return Some(hit);
                    }
                }
                if let Some(great_gp) = grandparent.parent() {
                    for sub in ["Inc", "inc", "include", "Include"] {
                        if let Some(hit) = try_load(&great_gp.join(sub).join(&norm)) {
                            return Some(hit);
                        }
                    }
                }
            }
        }
    }
    if let Some(dir) = doc_dir {
        for base in [dir.to_path_buf(), dir.join("inc"), dir.join("include")] {
            if let Some(hit) = try_load(&base.join(&norm)) {
                return Some(hit);
            }
        }
    }

    // 2. Configured include directories (`-I`) followed by system include directories (`-isystem` / shared `sysinc/`)
    for inc in include_dirs.iter().chain(system_include_dirs.iter()) {
        let inc_path = Path::new(inc);
        if inc_path.is_absolute() {
            if let Some(hit) = try_load(&inc_path.join(&norm)) {
                return Some(hit);
            }
        } else {
            if let Some(proj) = project_root {
                if let Some(hit) = try_load(&proj.join(inc_path).join(&norm)) {
                    return Some(hit);
                }
            }
            if let Some(ws) = workspace_root {
                if let Some(hit) = try_load(&ws.join(inc_path).join(&norm)) {
                    return Some(hit);
                }
            }
        }
    }

    // 3. Direct under project_root / workspace_root
    if let Some(proj) = project_root {
        if let Some(hit) = try_load(&proj.join(&norm)) {
            return Some(hit);
        }
    }
    if let Some(ws) = workspace_root {
        if let Some(hit) = try_load(&ws.join(&norm)) {
            return Some(hit);
        }
    }

    // 4. Cached workspace source file scan (Workspace mode ONLY — never scan disk in StandaloneDocument mode)
    let ws = workspace_root?;
    let search_root = project_root.unwrap_or(ws);
    let scanned = scan_project_files(search_root);
    let cur_norm = current_rel_path
        .map(|s| s.replace('\\', "/"))
        .unwrap_or_default();
    let suffix = format!("/{norm}");
    let suffix_lower = suffix.to_ascii_lowercase();
    let norm_lower = norm.to_ascii_lowercase();
    let basename = norm.rsplit('/').next().unwrap_or(&norm);
    let basename_lower = basename.to_ascii_lowercase();

    let mut best: Option<(u8, usize, &Arc<CachedFile>)> = None;
    for cf in scanned.files.iter() {
        let rel = relative_slash_path(&cf.path, &[ws, search_root]);
        let rel_lower = rel.to_ascii_lowercase();
        let file_name = cf.path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let tier = if rel == norm || rel.ends_with(&suffix) {
            Some(3u8)
        } else if rel_lower == norm_lower || rel_lower.ends_with(&suffix_lower) {
            Some(2u8)
        } else if !norm.contains('/') && file_name.eq_ignore_ascii_case(&basename_lower) {
            Some(1u8)
        } else {
            None
        };
        if let Some(t) = tier {
            let prox = if cur_norm.is_empty() {
                0
            } else {
                shared_dir_prefix_score(&cur_norm, &rel)
            };
            let better = match best {
                None => true,
                Some((bt, bp, _)) => t > bt || (t == bt && prox > bp),
            };
            if better {
                best = Some((t, prox, cf));
            }
        }
    }

    best.map(|(_, _, cf)| {
        build_header_lookup_result_in_scope(
            workspace_root,
            project_root,
            doc_dir,
            system_include_dirs,
            &cf.path,
            raw_include,
            &cf.content,
            "tree-sitter",
        )
    })
}

/// Extract quoted local `#include "..."` header paths from C/C++ source text.
fn extract_quoted_includes(source: &str) -> Vec<&str> {
    let mut out = Vec::new();
    for line in source.lines() {
        let trimmed = line.trim_start();
        let Some(after_hash) = trimmed.strip_prefix('#') else {
            continue;
        };
        let after_ws = after_hash.trim_start();
        let Some(after_inc) = after_ws.strip_prefix("include") else {
            continue;
        };
        let rest = after_inc.trim_start();
        if let Some(inner) = rest.strip_prefix('"') {
            if let Some(end) = inner.find('"') {
                let hdr = inner[..end].trim();
                if !hdr.is_empty() {
                    out.push(hdr);
                }
            }
        }
    }
    out
}

/// Collect the bounded local translation-unit files rooted at `anchor_abs`:
/// - `anchor_abs` itself,
/// - companion `.c`/`.cpp` source file when `anchor_abs` is a header (e.g. `Core/Inc/key.h` -> `Core/Src/key.c`),
/// - local quoted `#include "..."` headers resolved via same-dir and standard embedded sibling
///   include layouts (`../Inc`, `../inc`, `../include`, `Inc`, `../../Inc`) up to depth 2 (max 16 files).
///
/// Every probed path is strictly canonicalized and bounded inside authorized workspace / project /
/// doc / include roots and loaded through `FILE_CACHE` with zero recursive directory scanning.
pub(crate) fn collect_anchor_tu_files(
    anchor_abs: &Path,
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    include_dirs: &[String],
    system_include_dirs: &[String],
) -> Vec<Arc<CachedFile>> {
    const MAX_TU_FILES: usize = 16;
    const MAX_DEPTH: usize = 2;

    let ws_canon = workspace_root.and_then(|w| fs::canonicalize(w).ok());
    let proj_canon = project_root.and_then(|p| fs::canonicalize(p).ok());
    let doc_dir_canon = doc_dir.and_then(|d| fs::canonicalize(d).ok());
    let base_for_rel = project_root.or(workspace_root);
    let allowed_extra_roots: Vec<PathBuf> = include_dirs
        .iter()
        .chain(system_include_dirs.iter())
        .filter_map(|d| {
            let p = Path::new(d);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                base_for_rel?.join(p)
            };
            fs::canonicalize(full).ok()
        })
        .collect();

    let is_authorized = |canon: &Path| -> bool {
        ws_canon.as_ref().is_some_and(|w| canon.starts_with(w))
            || proj_canon.as_ref().is_some_and(|p| canon.starts_with(p))
            || doc_dir_canon.as_ref().is_some_and(|d| canon.starts_with(d))
            || allowed_extra_roots.iter().any(|r| canon.starts_with(r))
    };

    let mut seen = std::collections::HashSet::<PathBuf>::new();
    let mut result: Vec<Arc<CachedFile>> = Vec::new();
    let mut queue = std::collections::VecDeque::<(Arc<CachedFile>, usize)>::new();

    let try_push = |cand: &Path,
                    depth: usize,
                    seen: &mut std::collections::HashSet<PathBuf>,
                    result: &mut Vec<Arc<CachedFile>>,
                    queue: &mut std::collections::VecDeque<(Arc<CachedFile>, usize)>|
     -> bool {
        if result.len() >= MAX_TU_FILES || !cand.is_file() {
            return false;
        }
        let Ok(canon) = fs::canonicalize(cand) else {
            return false;
        };
        if !is_authorized(&canon) || !seen.insert(canon.clone()) {
            return false;
        }
        let clean = strip_verbatim_prefix(&canon);
        let Some(cf) = get_or_load_file(&clean) else {
            return false;
        };
        result.push(Arc::clone(&cf));
        if depth < MAX_DEPTH {
            queue.push_back((cf, depth));
        }
        true
    };

    if !try_push(anchor_abs, 0, &mut seen, &mut result, &mut queue) {
        return result;
    }

    // If the anchor itself is a header (`Core/Inc/key.h`), also probe its companion `.c`/`.cpp`
    // implementation (`Core/Src/key.c`, same dir `key.c`) so `extern` globals & prototypes upgrade.
    let anchor_ext = anchor_abs
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    if matches!(anchor_ext.as_deref(), Some("h" | "hpp" | "hh" | "hxx")) {
        if let (Some(stem), Some(parent)) = (
            anchor_abs.file_stem().and_then(|s| s.to_str()),
            anchor_abs.parent(),
        ) {
            let mut dirs = vec![parent.to_path_buf()];
            if let Some(gp) = parent.parent() {
                for sub in ["Src", "src", "Source", "source"] {
                    dirs.push(gp.join(sub));
                }
            }
            'companion: for dir in dirs {
                for ext in ["c", "cpp", "cc", "cxx"] {
                    let cand = dir.join(format!("{stem}.{ext}"));
                    if try_push(&cand, 1, &mut seen, &mut result, &mut queue) {
                        break 'companion;
                    }
                }
            }
        }
    }

    while let Some((cf, depth)) = queue.pop_front() {
        if result.len() >= MAX_TU_FILES {
            break;
        }
        let Some(parent) = cf.path.parent() else {
            continue;
        };
        for raw_hdr in extract_quoted_includes(&cf.content) {
            if result.len() >= MAX_TU_FILES {
                break;
            }
            let norm = raw_hdr.replace('\\', "/");
            let norm = norm.trim_start_matches("./");
            if norm.is_empty() {
                continue;
            }
            if try_push(&parent.join(norm), depth + 1, &mut seen, &mut result, &mut queue) {
                continue;
            }
            let mut found = false;
            for sub in ["Inc", "inc", "include", "Include"] {
                if try_push(
                    &parent.join(sub).join(norm),
                    depth + 1,
                    &mut seen,
                    &mut result,
                    &mut queue,
                ) {
                    found = true;
                    break;
                }
            }
            if found {
                continue;
            }
            if let Some(gp) = parent.parent() {
                for sub in ["Inc", "inc", "include", "Include"] {
                    if try_push(
                        &gp.join(sub).join(norm),
                        depth + 1,
                        &mut seen,
                        &mut result,
                        &mut queue,
                    ) {
                        found = true;
                        break;
                    }
                }
                if !found {
                    if let Some(ggp) = gp.parent() {
                        for sub in ["Inc", "inc", "include", "Include"] {
                            if try_push(
                                &ggp.join(sub).join(norm),
                                depth + 1,
                                &mut seen,
                                &mut result,
                                &mut queue,
                            ) {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    result
}
