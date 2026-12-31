use crate::cache::{get_or_load_file, with_exclude_dirs};
use crate::clangd::ClangdClient;
use crate::layout::{compute_struct_layouts, AbiSpec, StructLayout};
use crate::macros::{
    collect_defines_for_scope, detect_header_guard, evaluate_enum_constant_with_extra_files,
    evaluate_macro, find_inactive_regions, InactiveRegion, MacroDef, MacroEvalResult, MacroLookup,
    MacroScope,
};
use crate::project::{virtual_snippet_path_for_slot, ProjectCompileInfo, VIRTUAL_TU_SLOTS};
use crate::symbols::{
    build_context_lines, build_header_lookup_result_in_scope, classify_symbol_path_in_scope,
    collect_anchor_tu_files, enrich_definition_span, find_include_in_scope,
    find_symbol_in_anchor_tu, find_symbol_in_scope, inspect_cursor_ast_context, is_asm_lang,
    is_linker_lang, parse_include_symbol_name, resolve_code_anchor_path_in_scope,
    with_context_lines_enabled, SymbolLocation, SymbolOrigin, SymbolPeekInfo,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Explicit code-analysis scope separating a full project workspace from a standalone external
/// or untitled document (zero fake sentinel paths, zero unintended disk scans).
#[derive(Clone, Copy)]
pub enum AnalysisScope<'a> {
    Workspace {
        workspace_root: &'a Path,
        project_root: Option<&'a Path>,
        compile_info: &'a ProjectCompileInfo,
        clangd: Option<&'a ClangdClient>,
    },
    StandaloneDocument {
        /// Parent directory of the opened external document on disk (used ONLY for O(1) explicit
        /// relative `#include "..."` lookups — NEVER recursively scanned).
        doc_dir: Option<&'a Path>,
        /// Shared application-level system include dirs (built-in bare-metal `sysinc/` shims).
        system_include_dirs: &'a [String],
    },
}

impl<'a> AnalysisScope<'a> {
    pub fn workspace_root(&self) -> Option<&'a Path> {
        match self {
            Self::Workspace { workspace_root, .. } => Some(*workspace_root),
            Self::StandaloneDocument { .. } => None,
        }
    }

    pub fn project_root(&self) -> Option<&'a Path> {
        match self {
            Self::Workspace { project_root, .. } => *project_root,
            Self::StandaloneDocument { .. } => None,
        }
    }

    pub fn doc_dir(&self) -> Option<&'a Path> {
        match self {
            Self::Workspace { .. } => None,
            Self::StandaloneDocument { doc_dir, .. } => *doc_dir,
        }
    }

    pub fn clangd(&self) -> Option<&'a ClangdClient> {
        match self {
            Self::Workspace { clangd, .. } => *clangd,
            Self::StandaloneDocument { .. } => None,
        }
    }

    pub fn include_dirs(&self) -> &'a [String] {
        match self {
            Self::Workspace { compile_info, .. } => &compile_info.include_dirs,
            Self::StandaloneDocument { .. } => &[],
        }
    }

    pub fn system_include_dirs(&self) -> &'a [String] {
        match self {
            Self::Workspace { compile_info, .. } => &compile_info.system_include_dirs,
            Self::StandaloneDocument {
                system_include_dirs,
                ..
            } => system_include_dirs,
        }
    }

    pub fn cli_defines(&self) -> &'a [(String, String)] {
        match self {
            Self::Workspace { compile_info, .. } => &compile_info.defines,
            Self::StandaloneDocument { .. } => &[],
        }
    }

    pub fn exclude_dirs(&self) -> &'a [String] {
        match self {
            Self::Workspace { compile_info, .. } => &compile_info.exclude_dirs,
            Self::StandaloneDocument { .. } => &[],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsOutput {
    pub inactive_regions: Vec<InactiveRegion>,
    pub struct_layouts: Vec<StructLayout>,
    pub engine_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSymbolOutput {
    pub definition: Option<SymbolLocation>,
    pub macro_eval: Option<MacroEvalResult>,
    pub hover_text: Option<String>,
    pub peek: Option<SymbolPeekInfo>,
}

pub struct ResolveSymbolInput<'a> {
    pub scope: AnalysisScope<'a>,
    pub symbol_name: &'a str,
    pub code: &'a str,
    /// Optional peer C/C++ code blocks from the same Markdown document for document-wide coherence.
    pub peer_code: Option<&'a str>,
    pub language: &'a str,
    pub rel_path: Option<&'a str>,
    pub line: Option<usize>,
    pub col: Option<usize>,
    pub anchor_src: Option<&'a str>,
    pub anchor_start_line: Option<usize>,
    pub abi: &'a AbiSpec,
    /// When `false` (Ctrl+Hover peek path), skips building 1,001–2,000 `ContextLine` strings
    /// while still returning full `definition` coordinates and `peek` metadata.
    pub include_context_lines: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualSnippetDoc {
    pub code: String,
    pub preamble_lines: usize,
}

pub fn is_c_family_lang(lang: &str) -> bool {
    matches!(
        lang.trim().to_ascii_lowercase().as_str(),
        "c" | "cpp" | "c++" | "cc" | "cxx" | "h" | "hpp" | "hh" | "hxx"
    )
}

pub fn is_cpp_lang(lang: &str) -> bool {
    matches!(
        lang.trim().to_ascii_lowercase().as_str(),
        "cpp" | "c++" | "cc" | "cxx" | "hpp" | "hh" | "hxx"
    )
}

fn has_header_include(code: &str, header_name: &str) -> bool {
    for line in code.lines() {
        let trimmed = line.trim_start();
        let Some(after_hash) = trimmed.strip_prefix('#') else {
            continue;
        };
        let Some(after_inc) = after_hash.trim_start().strip_prefix("include") else {
            continue;
        };
        if after_inc.contains(header_name) {
            return true;
        }
    }
    false
}

fn sanitize_default_header(raw: &str) -> Option<&str> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('<').trim_matches('>');
    if trimmed.is_empty()
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || trimmed.contains('"')
        || trimmed.contains("..")
        || trimmed.bytes().any(|b| b < 0x20)
    {
        return None;
    }
    Some(trimmed)
}

/// Prepare an unanchored Markdown C/C++ snippet for `clangd` as an in-memory Virtual Translation Unit.
/// Injects ONLY missing minimal standard headers (`<stdint.h>`, `<stdbool.h>`, `<stddef.h>`) plus
/// any workspace-configured `code.defaultHeaders`, tracking exact preamble line offsets.
pub fn wrap_virtual_c_snippet(code: &str) -> VirtualSnippetDoc {
    wrap_virtual_c_snippet_with_headers(code, &[])
}

pub fn wrap_virtual_c_snippet_with_headers(
    code: &str,
    default_headers: &[String],
) -> VirtualSnippetDoc {
    let mut preamble = String::new();
    let mut preamble_lines = 0usize;
    for header in ["stdint.h", "stdbool.h", "stddef.h"] {
        if !has_header_include(code, header) {
            preamble.push_str(&format!("#include <{header}>\n"));
            preamble_lines += 1;
        }
    }
    for raw_hdr in default_headers {
        let Some(hdr) = sanitize_default_header(raw_hdr) else {
            continue;
        };
        if !has_header_include(code, hdr) {
            preamble.push_str(&format!("#include \"{hdr}\"\n"));
            preamble_lines += 1;
        }
    }
    if preamble_lines == 0 {
        VirtualSnippetDoc {
            code: code.to_string(),
            preamble_lines: 0,
        }
    } else {
        preamble.push_str(code);
        VirtualSnippetDoc {
            code: preamble,
            preamble_lines,
        }
    }
}

/// Shift `clangd` inactive regions computed on a virtual TU back to 1-based lines of the user's snippet.
pub fn remap_virtual_inactive_regions(
    regions: Vec<InactiveRegion>,
    preamble_lines: usize,
    snippet_line_count: usize,
) -> Vec<InactiveRegion> {
    if snippet_line_count == 0 {
        return Vec::new();
    }
    regions
        .into_iter()
        .filter_map(|mut r| {
            if r.end_line <= preamble_lines {
                return None;
            }
            r.start_line = r
                .start_line
                .saturating_sub(preamble_lines)
                .max(1)
                .min(snippet_line_count);
            r.end_line = r
                .end_line
                .saturating_sub(preamble_lines)
                .max(r.start_line)
                .min(snippet_line_count);
            Some(r)
        })
        .collect()
}

fn same_path(a: &Path, b: &Path) -> bool {
    emde_core::fs::paths_equal_norm(a, b)
}

/// Resolve inactive `#if`/`#ifdef`/`#if 0` regions through the unified Route B pipeline:
/// real source files use `clangd` when available; unanchored Markdown snippets go straight to
/// the millisecond static preprocessor with zero-copy `MacroScope` so opening 40 `#if` blocks
/// never queues 80–900 ms per block inside a shared virtual TU lock.
#[allow(clippy::too_many_arguments)]
pub fn resolve_inactive_regions<L: MacroLookup + ?Sized>(
    _workspace_root: &Path,
    _project_root: Option<&Path>,
    _compile_info: &ProjectCompileInfo,
    clangd: Option<&ClangdClient>,
    file_path: Option<&Path>,
    language: &str,
    code: &str,
    defines: &L,
) -> Vec<InactiveRegion> {
    if !(code.contains('#') && code.contains("if")) {
        return Vec::new();
    }
    let lang_l = if is_cpp_lang(language) { "cpp" } else { "c" };
    if let (Some(client), Some(path)) = (clangd, file_path) {
        if let Some(regions) = client.inactive_regions(path, lang_l, code) {
            return regions;
        }
    }
    find_inactive_regions(code, defines)
}

/// Unified semantic analysis (`#if`/`#ifdef` inactive dimming + ABI struct memory layout)
/// across BOTH full workspaces and standalone documents with same-document peer block coherence.
#[allow(clippy::too_many_arguments)]
pub fn analyze_semantics(
    scope: AnalysisScope<'_>,
    code: &str,
    peer_code: Option<&str>,
    language: &str,
    rel_path: Option<&str>,
    abi: &AbiSpec,
    clangd_running: bool,
) -> SemanticsOutput {
    analyze_semantics_with_anchor(
        scope,
        code,
        peer_code,
        language,
        rel_path,
        None,
        abi,
        clangd_running,
    )
}

/// Like `analyze_semantics`, also accepting an optional `anchor_src` (for Markdown code blocks
/// anchored to a real `.c`/`.h` file) so `#if` dimming evaluates against the anchored file's own
/// local `#include "..."` companion headers even when outside `projectRoot`.
#[allow(clippy::too_many_arguments)]
pub fn analyze_semantics_with_anchor(
    scope: AnalysisScope<'_>,
    code: &str,
    peer_code: Option<&str>,
    language: &str,
    rel_path: Option<&str>,
    anchor_src: Option<&str>,
    abi: &AbiSpec,
    clangd_running: bool,
) -> SemanticsOutput {
    with_exclude_dirs(scope.exclude_dirs(), || {
        analyze_semantics_inner(
            scope,
            code,
            peer_code,
            language,
            rel_path,
            anchor_src,
            abi,
            clangd_running,
        )
    })
}

fn is_path_outside_project_root(path: &Path, project_root: Option<&Path>) -> bool {
    let Some(pr) = project_root else {
        return false;
    };
    let Ok(canon_p) = std::fs::canonicalize(path) else {
        return false;
    };
    let Ok(canon_pr) = std::fs::canonicalize(pr) else {
        return false;
    };
    !canon_p.starts_with(&canon_pr)
}

#[allow(clippy::too_many_arguments)]
fn analyze_semantics_inner(
    scope: AnalysisScope<'_>,
    code: &str,
    peer_code: Option<&str>,
    language: &str,
    rel_path: Option<&str>,
    anchor_src: Option<&str>,
    abi: &AbiSpec,
    clangd_running: bool,
) -> SemanticsOutput {
    let lang_l = language.trim().to_ascii_lowercase();
    let engine_mode = if clangd_running {
        "clangd".to_string()
    } else {
        "static-fallback".to_string()
    };
    if !is_c_family_lang(&lang_l) {
        return SemanticsOutput {
            inactive_regions: Vec::new(),
            struct_layouts: Vec::new(),
            engine_mode,
        };
    }

    let needs_preproc = code.contains('#') && code.contains("if");
    let needs_layout = code.contains("struct") || code.contains("union");
    if !needs_preproc && !needs_layout {
        return SemanticsOutput {
            inactive_regions: Vec::new(),
            struct_layouts: Vec::new(),
            engine_mode,
        };
    }

    let ws_root = scope.workspace_root();
    let proj_root = scope.project_root();
    let doc_dir = scope.doc_dir();
    let inc_dirs = scope.include_dirs();
    let sysinc_dirs = scope.system_include_dirs();

    // Never pre-populate `code`'s own `#define` directives before running conditional-compilation
    // analysis: `find_inactive_regions` executes `#define`/`#undef` in top-to-bottom source order
    // (preventing line 2 `#define APP_H` from time-traveling before line 1 `#ifndef APP_H`).
    let mut defines = collect_defines_for_scope(
        ws_root,
        proj_root,
        scope.cli_defines(),
        peer_code,
        None,
    );
    let detected_guard = detect_header_guard(code);
    if let Some(path) = rel_path {
        defines = defines.with_excluded_file(path);
    } else if let Some(ref guard_name) = detected_guard {
        if let Some(def) = defines.base_arc().get(guard_name) {
            if let SymbolOrigin::WorkspaceFile { ref rel_path } = def.origin {
                let guard_file = rel_path.clone();
                defines = defines.with_excluded_file(&guard_file);
            }
        }
    }

    // Overlay macros from anchor-local TU companion headers (e.g. `01_Provincial_MultiFile/Core/Inc/key.h`
    // for an anchored excerpt from `key.c`) so `#if KEY_MODE_DOUBLE_CLICK == 1` evaluates against the
    // anchored sub-project's true headers rather than an unrelated `projectRoot`.
    let effective_anchor = anchor_src.or(rel_path);
    let anchor_abs = effective_anchor.and_then(|src| {
        resolve_code_anchor_path_in_scope(ws_root, proj_root, doc_dir, sysinc_dirs, src)
    });
    if let Some(ref abs) = anchor_abs {
        let tu_files =
            collect_anchor_tu_files(abs, ws_root, proj_root, doc_dir, inc_dirs, sysinc_dirs);
        let mut roots: Vec<&Path> = Vec::with_capacity(2);
        if let Some(ws) = ws_root {
            roots.push(ws);
        }
        if let Some(pr) = proj_root {
            roots.push(pr);
        }
        let skip_anchor_self = rel_path.is_some() || detected_guard.is_some();
        for cf in &tu_files {
            if skip_anchor_self && same_path(&cf.path, abs) {
                continue;
            }
            let rel = crate::cache::relative_slash_path(&cf.path, &roots);
            defines.insert_cached_file_defines(cf, &rel);
        }
    }

    let inactive_regions = if !needs_preproc {
        Vec::new()
    } else {
        match scope {
            AnalysisScope::Workspace {
                workspace_root,
                project_root,
                compile_info,
                clangd,
            } => {
                let file = rel_path.and_then(|path| {
                    resolve_code_anchor_path_in_scope(
                        Some(workspace_root),
                        project_root,
                        None,
                        &compile_info.system_include_dirs,
                        path,
                    )
                });
                let file_outside_proj = file
                    .as_deref()
                    .is_some_and(|f| is_path_outside_project_root(f, project_root));
                if file_outside_proj {
                    find_inactive_regions(code, &defines)
                } else {
                    resolve_inactive_regions(
                        workspace_root,
                        project_root,
                        compile_info,
                        clangd,
                        file.as_deref(),
                        &lang_l,
                        code,
                        &defines,
                    )
                }
            }
            AnalysisScope::StandaloneDocument { .. } => find_inactive_regions(code, &defines),
        }
    };

    let struct_layouts = if needs_layout {
        if code.contains("define") {
            if let Some(path) = rel_path {
                defines.insert_from_rel_path(code, Some(path));
            } else {
                defines.insert_from_source(code, SymbolOrigin::CurrentSnippet);
            }
        }
        compute_struct_layouts(code, abi, &defines)
    } else {
        Vec::new()
    };

    SemanticsOutput {
        inactive_regions,
        struct_layouts,
        engine_mode,
    }
}

/// Authoritative Rust resolver for clicking a `<!-- emde:src="..." symbol/region/lines="..." -->`
/// anchor badge: enforces canonical workspace/`projectRoot` boundaries, supports GBK/UTF-16 files,
/// extracts real Tree-sitter symbol/region/line ranges, and infers actual file language.
pub fn inspect_source_anchor_in_scope(
    workspace_root: &Path,
    config: &emde_core::workspace::WorkspaceConfig,
    current_doc_path: Option<&str>,
    raw_comment: &str,
) -> Option<SymbolLocation> {
    let anchor = emde_core::anchor::parse_anchor_comment(raw_comment, 1)?;
    let path = emde_core::anchor::resolve_anchor_source_path(
        workspace_root,
        config,
        current_doc_path,
        &anchor.src,
    )?;
    let source = get_or_load_file(&path)
        .map(|f| f.content.as_str().to_string())
        .or_else(|| emde_core::fs::read_text_auto_encoding(&path).ok())?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("c")
        .to_ascii_lowercase();
    let lang_label = match ext.as_str() {
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => "cpp",
        "s" | "asm" | "a51" | "armasm" | "gas" => "asm",
        "ld" | "lds" | "sct" | "icf" => "ld",
        "rs" => "rust",
        "py" => "python",
        other => other,
    };

    let (kind, name, start_line, end_line) = match &anchor.locator {
        emde_core::anchor::AnchorLocator::Symbol(sym) => {
            let (s, e) = crate::symbols::extract_symbol_source(lang_label, &source, sym)
                .map(|(s, e, _)| (s, e))
                .unwrap_or((1, source.lines().count().clamp(1, 20)));
            ("symbol", sym.clone(), s, e)
        }
        emde_core::anchor::AnchorLocator::Region(reg) => {
            let (s, e) = emde_core::anchor::extract_region(&source, reg)
                .map(|(s, e, _)| (s, e))
                .unwrap_or((1, source.lines().count().clamp(1, 20)));
            ("region", format!("#{reg}"), s, e)
        }
        emde_core::anchor::AnchorLocator::Lines { start, end } => {
            let (s, e) = emde_core::anchor::extract_lines(&source, *start, *end)
                .map(|(s, e, _)| (s, e))
                .unwrap_or((*start, *end));
            ("lines", format!("L{s}-{e}"), s, e)
        }
    };

    let proj_root = config
        .project_root
        .as_deref()
        .map(|p| workspace_root.join(p))
        .filter(|p| p.is_dir());
    let mut roots: Vec<&Path> = vec![workspace_root];
    if let Some(ref p) = proj_root {
        roots.push(p.as_path());
    }
    let rel_path = crate::cache::relative_slash_path(&path, &roots);
    let sig = source
        .lines()
        .nth(start_line.saturating_sub(1))
        .unwrap_or("")
        .trim()
        .to_string();

    Some(SymbolLocation {
        name,
        kind: kind.to_string(),
        origin: SymbolOrigin::WorkspaceFile {
            rel_path: rel_path.clone(),
        },
        file_path: emde_core::fs::normalize_slashes(&path),
        rel_path,
        start_line,
        end_line,
        signature: sig,
        context_lines: build_context_lines(&source, start_line, end_line, 500),
        source_engine: "tree-sitter".to_string(),
        language: Some(lang_label.to_string()),
    })
}

struct ClangdTargetDoc {
    path: PathBuf,
    lang_id: &'static str,
    full_src: String,
    abs_line0: usize,
    col0: usize,
    is_virtual: bool,
    virtual_slot: usize,
    preamble_lines: usize,
    whole_real_file: bool,
}

fn fnv1a_slot(bytes: &[u8]) -> usize {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    (h as usize) % VIRTUAL_TU_SLOTS
}

fn prepare_clangd_target(
    input: &ResolveSymbolInput<'_>,
    anchor_file_content: Option<&str>,
    resolved_anchor_start_line: Option<usize>,
) -> Option<ClangdTargetDoc> {
    let AnalysisScope::Workspace {
        workspace_root,
        project_root,
        compile_info,
        ..
    } = input.scope
    else {
        return None;
    };
    let (line, col) = (input.line?, input.col?);
    let lang_id = if is_cpp_lang(input.language) { "cpp" } else { "c" };
    let col0 = col.saturating_sub(1);

    // 1A: Anchored / real source file (including read-only `sysinc/` or `toolchain/` headers)
    if let Some(src_rel) = input.anchor_src {
        let target_file = resolve_code_anchor_path_in_scope(
            Some(workspace_root),
            project_root,
            None,
            &compile_info.system_include_dirs,
            src_rel,
        )?;
        let whole_file = input.rel_path == Some(src_rel);
        let full_src = if whole_file {
            input.code.to_string()
        } else {
            anchor_file_content?.to_string()
        };
        let abs_line0 = resolved_anchor_start_line.unwrap_or(1).saturating_sub(1)
            + line.saturating_sub(1);
        return Some(ClangdTargetDoc {
            path: target_file,
            lang_id,
            full_src,
            abs_line0,
            col0,
            is_virtual: false,
            virtual_slot: 0,
            preamble_lines: 0,
            whole_real_file: whole_file,
        });
    }

    // 1B: Unanchored Markdown C/C++ snippet -> hashed slot inside bounded Virtual TU pool
    if input.code.trim().is_empty() {
        return None;
    }
    let virtual_slot = fnv1a_slot(input.code.as_bytes());
    let vpath = virtual_snippet_path_for_slot(
        workspace_root,
        project_root,
        compile_info,
        is_cpp_lang(input.language),
        virtual_slot,
    );
    let default_hdrs = if compile_info.virtual_default_headers == Some(false) {
        &[][..]
    } else {
        compile_info.default_headers.as_slice()
    };
    let wrapped = wrap_virtual_c_snippet_with_headers(input.code, default_hdrs);
    let abs_line0 = wrapped.preamble_lines + line.saturating_sub(1);
    Some(ClangdTargetDoc {
        path: vpath,
        lang_id,
        full_src: wrapped.code,
        abs_line0,
        col0,
        is_virtual: true,
        virtual_slot,
        preamble_lines: wrapped.preamble_lines,
        whole_real_file: false,
    })
}

/// O(1) direct definition lookup for known `#define` macros using the cached macro table
/// (skips scanning/Tree-sitter-parsing 50+ HAL headers such as 13k-line `stm32g431xx.h`).
fn build_macro_direct_location(
    def: &MacroDef,
    input: &ResolveSymbolInput<'_>,
) -> Option<SymbolLocation> {
    if !is_c_family_lang(input.language) {
        return None;
    }
    let start_line = def.source_line?;
    // Never shadow a lexical local variable / parameter or struct member access at the cursor
    if let Some(ctx) = inspect_cursor_ast_context(
        input.code,
        input.language,
        input.symbol_name,
        input.line,
        input.col,
    ) {
        if ctx.is_field_access || ctx.local_decl.is_some() {
            return None;
        }
    }

    let cached_file;
    let (source_text, file_path, rel_path, language): (&str, String, String, Option<String>) =
        match &def.origin {
            SymbolOrigin::WorkspaceFile { rel_path } => {
                let ws_root = input.scope.workspace_root();
                let proj_root = input.scope.project_root();
                let doc_dir = input.scope.doc_dir();
                let sysinc_dirs = input.scope.system_include_dirs();
                let abs = resolve_code_anchor_path_in_scope(
                    ws_root,
                    proj_root,
                    doc_dir,
                    sysinc_dirs,
                    rel_path,
                )?;
                cached_file = get_or_load_file(&abs)?;
                (
                    cached_file.content.as_str(),
                    abs.to_string_lossy().replace('\\', "/"),
                    rel_path.clone(),
                    None,
                )
            }
            SymbolOrigin::CurrentSnippet => (
                input.code,
                def.origin.virtual_file_tag().to_string(),
                def.origin.display_rel_path(),
                Some(input.language.to_string()),
            ),
            SymbolOrigin::CurrentDocument => (
                input.peer_code?,
                def.origin.virtual_file_tag().to_string(),
                def.origin.display_rel_path(),
                Some(input.language.to_string()),
            ),
            _ => return None,
        };

    if start_line == 0 {
        return None;
    }
    let mut iter = source_text.lines().skip(start_line - 1);
    let first_raw = iter.next()?;
    let first = first_raw.trim();
    if !first.starts_with('#') || !first.contains(input.symbol_name) {
        return None;
    }
    let mut end_line = start_line;
    let mut cur_raw = first_raw;
    while cur_raw.trim_end().ends_with('\\') {
        let Some(next_line) = iter.next() else {
            break;
        };
        end_line += 1;
        cur_raw = next_line;
    }
    Some(SymbolLocation {
        name: input.symbol_name.to_string(),
        kind: "macro".to_string(),
        origin: def.origin.clone(),
        file_path,
        rel_path,
        start_line,
        end_line,
        signature: first.to_string(),
        context_lines: build_context_lines(source_text, start_line, end_line, 500),
        source_engine: "tree-sitter".to_string(),
        language,
    })
}

pub fn resolve_symbol(input: ResolveSymbolInput<'_>) -> ResolveSymbolOutput {
    with_exclude_dirs(input.scope.exclude_dirs(), || {
        with_context_lines_enabled(input.include_context_lines, || resolve_symbol_inner(input))
    })
}

fn is_plain_c_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

/// Extract the C identifier token at 1-based `(line_1based, utf16_col_1based)` in `source`.
/// Used to detect `clangd` error-recovery mismatches (e.g. unknown `Key_t` in `volatile Key_t Key[4];`
/// causing Clang to recover `Key` as `volatile int[4]` and return `Key`'s location for `Key_t`).
fn ident_at_line_col(source: &str, line_1based: usize, utf16_col_1based: usize) -> Option<&str> {
    let line = source.lines().nth(line_1based.saturating_sub(1))?;
    let target_u16 = utf16_col_1based.saturating_sub(1);
    let mut u16_acc = 0usize;
    let mut byte_idx = line.len();
    for (idx, ch) in line.char_indices() {
        if u16_acc >= target_u16 {
            byte_idx = idx;
            break;
        }
        u16_acc += ch.len_utf16();
    }
    let bytes = line.as_bytes();
    if byte_idx >= bytes.len() {
        return None;
    }
    let is_id = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    if !is_id(bytes[byte_idx]) {
        return None;
    }
    let mut start = byte_idx;
    while start > 0 && is_id(bytes[start - 1]) {
        start -= 1;
    }
    let mut end = byte_idx + 1;
    while end < bytes.len() && is_id(bytes[end]) {
        end += 1;
    }
    let tok = &line[start..end];
    if is_plain_c_ident(tok) {
        Some(tok)
    } else {
        None
    }
}

fn resolve_symbol_inner(input: ResolveSymbolInput<'_>) -> ResolveSymbolOutput {
    let mut lsp_hover: Option<String> = None;
    let mut lsp_def: Option<SymbolLocation> = None;

    let ws_root = input.scope.workspace_root();
    let proj_root = input.scope.project_root();
    let doc_dir = input.scope.doc_dir();
    let inc_dirs = input.scope.include_dirs();
    let sysinc_dirs = input.scope.system_include_dirs();
    let clangd = input.scope.clangd();

    let effective_anchor_rel = input.anchor_src.or(input.rel_path);
    let anchor_abs_path = effective_anchor_rel.and_then(|src_rel| {
        resolve_code_anchor_path_in_scope(ws_root, proj_root, doc_dir, sysinc_dirs, src_rel)
    });
    let anchor_file_entry = anchor_abs_path.as_deref().and_then(get_or_load_file);
    let anchor_tu_files = anchor_abs_path
        .as_deref()
        .map(|abs| {
            collect_anchor_tu_files(abs, ws_root, proj_root, doc_dir, inc_dirs, sysinc_dirs)
        })
        .unwrap_or_default();
    let anchor_outside_project_root = anchor_abs_path
        .as_deref()
        .is_some_and(|abs| is_path_outside_project_root(abs, proj_root));

    let resolved_anchor_start_line: Option<usize> = input.anchor_start_line.or_else(|| {
        let full_src = anchor_file_entry.as_ref()?.content.as_str();
        let first_line = input.code.lines().find(|l| !l.trim().is_empty())?.trim();
        full_src
            .lines()
            .position(|l| l.trim() == first_line)
            .map(|idx| idx + 1)
    });

    let use_clangd = clangd.is_some()
        && is_c_family_lang(input.language)
        && !is_asm_lang(input.language)
        && !is_linker_lang(input.language);

    // === Dispatch 0: Dedicated `#include "..."` / `#include <...>` header resolution ===
    if let Some((header_path, _is_system)) = parse_include_symbol_name(input.symbol_name) {
        let mut resolved_header: Option<(SymbolLocation, SymbolPeekInfo)> = None;
        if use_clangd {
            if let Some(client) = clangd {
                if let Some(target) = prepare_clangd_target(
                    &input,
                    anchor_file_entry.as_ref().map(|e| e.content.as_str()),
                    resolved_anchor_start_line,
                ) {
                    let raw_def = if target.is_virtual {
                        client.with_virtual_tu_slot_lock(target.virtual_slot, || {
                            client
                                .sync_document(&target.path, target.lang_id, &target.full_src)
                                .ok()
                                .and_then(|uri| {
                                    client.definition(&uri, target.abs_line0, target.col0)
                                })
                        })
                    } else {
                        client
                            .sync_document(&target.path, target.lang_id, &target.full_src)
                            .ok()
                            .and_then(|uri| client.definition(&uri, target.abs_line0, target.col0))
                    };
                    if let Some(def) = raw_def {
                        let def_path = PathBuf::from(&def.file_path);
                        if !target.is_virtual || !same_path(&def_path, &target.path) {
                            if let Some(def_cached) = get_or_load_file(&def_path) {
                                resolved_header = Some(build_header_lookup_result_in_scope(
                                    ws_root,
                                    proj_root,
                                    doc_dir,
                                    sysinc_dirs,
                                    &def_path,
                                    input.symbol_name,
                                    &def_cached.content,
                                    "clangd",
                                ));
                            }
                        }
                    }
                }
            }
        }
        let resolved_header = resolved_header.or_else(|| {
            find_include_in_scope(
                ws_root,
                proj_root,
                doc_dir,
                inc_dirs,
                sysinc_dirs,
                input.rel_path.or(input.anchor_src),
                header_path,
                input.symbol_name,
            )
        });
        let (definition, peek) = match resolved_header {
            Some((loc, pk)) => (Some(loc), Some(pk)),
            None => (None, None),
        };
        return ResolveSymbolOutput {
            definition,
            macro_eval: None,
            hover_text: None,
            peek,
        };
    }

    // === Layer 1: C/C++ Frontend (`clangd` — real file OR virtual snippet TU in Workspace mode) ===
    if use_clangd {
        if let Some(client) = clangd {
            if let Some(target) = prepare_clangd_target(
                &input,
                anchor_file_entry.as_ref().map(|e| e.content.as_str()),
                resolved_anchor_start_line,
            ) {
                let query_result = if target.is_virtual {
                    client.with_virtual_tu_slot_lock(target.virtual_slot, || {
                        client
                            .sync_document(&target.path, target.lang_id, &target.full_src)
                            .ok()
                            .map(|uri| {
                                client.definition_and_hover(&uri, target.abs_line0, target.col0)
                            })
                    })
                } else {
                    client
                        .sync_document(&target.path, target.lang_id, &target.full_src)
                        .ok()
                        .map(|uri| {
                            client.definition_and_hover(&uri, target.abs_line0, target.col0)
                        })
                };
                if let Some((raw_def, raw_hover)) = query_result {
                    lsp_hover = raw_hover.map(|h| h.contents);
                    if let Some(def) = raw_def {
                        let def_path = PathBuf::from(&def.file_path);
                        if target.is_virtual && same_path(&def_path, &target.path) {
                            if def.line > target.preamble_lines {
                                let user_line = def.line - target.preamble_lines;
                                let (resolved_name, resolved_kind, span_start, span_end) =
                                    enrich_definition_span(
                                        input.language,
                                        input.code,
                                        input.symbol_name,
                                        user_line,
                                        Some(def.col),
                                    );
                                let sig = input
                                    .code
                                    .lines()
                                    .nth(span_start.saturating_sub(1))
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                let origin = SymbolOrigin::CurrentSnippet;
                                lsp_def = Some(SymbolLocation {
                                    name: resolved_name,
                                    kind: resolved_kind,
                                    file_path: origin.virtual_file_tag().to_string(),
                                    rel_path: origin.display_rel_path(),
                                    origin,
                                    start_line: span_start,
                                    end_line: span_end,
                                    signature: sig,
                                    context_lines: build_context_lines(
                                        input.code,
                                        span_start,
                                        span_end,
                                        500,
                                    ),
                                    source_engine: "clangd".to_string(),
                                    language: Some(input.language.to_string()),
                                });
                            }
                        } else if let Some(def_cached) = get_or_load_file(&def_path) {
                            let def_text =
                                if target.whole_real_file && same_path(&def_path, &target.path) {
                                    target.full_src.as_str()
                                } else {
                                    def_cached.content.as_str()
                                };
                            // Guard against `clangd` error-recovery mismatches (e.g. when a missing
                            // local header causes `volatile Key_t Key[4];` to recover `Key` as `int[4]`
                            // and return `Key`'s token range when querying `Key_t`).
                            let clangd_ident_mismatch = is_plain_c_ident(input.symbol_name)
                                && ident_at_line_col(def_text, def.line, def.col)
                                    .is_some_and(|tok| tok != input.symbol_name);
                            if clangd_ident_mismatch {
                                lsp_hover = None;
                            } else {
                                let (origin, rel) = classify_symbol_path_in_scope(
                                    ws_root,
                                    proj_root,
                                    doc_dir,
                                    sysinc_dirs,
                                    &def_path,
                                );
                                let def_lang = def_path
                                    .extension()
                                    .and_then(|e| e.to_str())
                                    .unwrap_or("c");
                                let (resolved_name, resolved_kind, span_start, span_end) =
                                    enrich_definition_span(
                                        def_lang,
                                        def_text,
                                        input.symbol_name,
                                        def.line,
                                        Some(def.col),
                                    );
                                let sig = def_text
                                    .lines()
                                    .nth(span_start.saturating_sub(1))
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                lsp_def = Some(SymbolLocation {
                                    name: resolved_name,
                                    kind: resolved_kind,
                                    origin,
                                    file_path: def.file_path.replace('\\', "/"),
                                    rel_path: rel,
                                    start_line: span_start,
                                    end_line: span_end,
                                    signature: sig,
                                    context_lines: build_context_lines(
                                        def_text,
                                        span_start,
                                        span_end,
                                        500,
                                    ),
                                    source_engine: "clangd".to_string(),
                                    language: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // === Layer 2: Unified Symbol Graph & Document-Coherent Static Engine ===
    let is_upgradeable_forward_decl = |d: &SymbolLocation| -> bool {
        if d.kind == "declaration" {
            return true;
        }
        d.kind == "variable"
            && d.signature.trim_start().starts_with("extern ")
            && !d.signature.contains('=')
    };

    // When the anchored/real file sits OUTSIDE `projectRoot` (multi-subproject workspace such as
    // `01_Provincial_MultiFile/Core/Src/key.c` while `projectRoot` is `03_National_ThreeFile_Minimal`),
    // `clangd`'s `compile_commands.json` lacks that sub-project's local `-I` dirs and error-recovers
    // local types as `int` (`volatile int Key[4]`). Authoritatively resolve symbols defined inside
    // `anchor_tu_files` from the local TU first, while still letting `clangd` / `projectRoot` resolve
    // shared HAL/CMSIS symbols (`HAL_GetTick`, `GPIOB`, `uint32_t`).
    let mut anchor_tu_priority_def: Option<SymbolLocation> = None;
    if anchor_outside_project_root && !anchor_tu_files.is_empty() {
        if let Some(hit) = find_symbol_in_anchor_tu(
            ws_root,
            proj_root,
            &anchor_tu_files,
            input.symbol_name,
            Some(input.code),
            input.language,
            input.line,
            input.col,
        ) {
            // Drop potentially corrupted clangd `int`-recovery hover/def for local sub-project symbols
            lsp_def = None;
            lsp_hover = None;
            anchor_tu_priority_def = Some(hit);
        }
    }

    // When `clangd` already resolved a non-forward definition AND its hover confirms a plain
    // function/param/local/global (never a macro, enum, struct, union, field, or typedef), skip
    // scanning/loading the workspace macro table completely.
    let clangd_confirmed_non_macro = anchor_tu_priority_def.is_none()
        && lsp_def
            .as_ref()
            .is_some_and(|d| !is_upgradeable_forward_decl(d))
        && lsp_hover
            .as_deref()
            .and_then(crate::symbols::parse_clangd_hover_kind)
            .is_some_and(|k| matches!(k.as_str(), "fn" | "param" | "local" | "global"));

    let mut defines: MacroScope = if clangd_confirmed_non_macro {
        MacroScope::empty()
    } else {
        collect_defines_for_scope(
            ws_root,
            proj_root,
            input.scope.cli_defines(),
            input.peer_code,
            input.rel_path.is_none().then_some(input.code),
        )
    };
    if !clangd_confirmed_non_macro {
        if !anchor_tu_files.is_empty() {
            let mut roots: Vec<&Path> = Vec::with_capacity(2);
            if let Some(ws) = ws_root {
                roots.push(ws);
            }
            if let Some(pr) = proj_root {
                roots.push(pr);
            }
            for cf in &anchor_tu_files {
                if let (Some(_), Some(ref abs)) = (input.rel_path, &anchor_abs_path) {
                    if same_path(&cf.path, abs) {
                        continue;
                    }
                }
                let rel = crate::cache::relative_slash_path(&cf.path, &roots);
                defines.insert_cached_file_defines(cf, &rel);
            }
        }
        if let Some(rel) = input.rel_path {
            if input.code.contains('#') && input.code.contains("define") {
                defines.insert_from_rel_path(input.code, Some(rel));
            }
        }
    }
    // Match `find_symbol_in_scope` priority: anchor-TU / dirty WorkspaceFile macros win first,
    // followed by project-wide WorkspaceFile macros (Priority 3), ahead of Markdown snippet/document
    // overlays (Priority 4).
    let direct_macro_def = if clangd_confirmed_non_macro {
        None
    } else if let Some(ov) = defines
        .overlay_get(input.symbol_name)
        .filter(|d| matches!(d.origin, SymbolOrigin::WorkspaceFile { .. }))
    {
        Some(ov)
    } else if input.rel_path.is_some() {
        defines.get_macro(input.symbol_name)
    } else {
        defines
            .base_arc()
            .get(input.symbol_name)
            .or_else(|| defines.get_macro(input.symbol_name))
    };

    let definition = match anchor_tu_priority_def.or(lsp_def) {
        Some(ref d) if is_upgradeable_forward_decl(d) => {
            let upgraded = find_symbol_in_scope(
                ws_root,
                proj_root,
                doc_dir,
                input.symbol_name,
                None,
                input.peer_code,
                input.language,
                None,
                None,
                effective_anchor_rel,
                None,
                inc_dirs,
                sysinc_dirs,
            )
            .filter(|cand| {
                matches!(cand.kind.as_str(), "function" | "label" | "linker_symbol")
                    || (cand.kind == "variable"
                        && (!cand.signature.trim_start().starts_with("extern ")
                            || cand.signature.contains('=')))
            });
            upgraded.or_else(|| Some(d.clone()))
        }
        other => other
            .or_else(|| direct_macro_def.and_then(|d| build_macro_direct_location(d, &input)))
            .or_else(|| {
                find_symbol_in_scope(
                    ws_root,
                    proj_root,
                    doc_dir,
                    input.symbol_name,
                    Some(input.code),
                    input.peer_code,
                    input.language,
                    input.line,
                    input.col,
                    effective_anchor_rel,
                    resolved_anchor_start_line,
                    inc_dirs,
                    sysinc_dirs,
                )
            }),
    };

    // Only run project-wide enum evaluation after `definition` is resolved:
    // if `definition` is already known to be a function/struct/typedef/variable/local/etc.,
    // skip scanning `.c`/`.h` enum indices completely (prevents parsing 40 HAL `.c` call-site files!).
    let skip_enum_scan = direct_macro_def.is_some()
        || definition.as_ref().is_some_and(|d| {
            matches!(
                d.kind.as_str(),
                "function"
                    | "struct"
                    | "union"
                    | "typedef"
                    | "declaration"
                    | "field"
                    | "label"
                    | "linker_symbol"
                    | "param"
                    | "parameter"
                    | "local"
                    | "variable"
                    | "macro"
            )
        });
    let macro_eval = evaluate_macro(input.symbol_name, &defines).or_else(|| {
        if skip_enum_scan {
            None
        } else {
            evaluate_enum_constant_with_extra_files(
                ws_root,
                proj_root,
                &anchor_tu_files,
                input.symbol_name,
                &defines,
                input.peer_code,
                Some(input.code),
            )
        }
    });

    let def_source_override = definition.as_ref().and_then(|def| {
        let rel = input.rel_path?;
        if emde_core::fs::paths_equal_norm(Path::new(rel), Path::new(&def.rel_path)) {
            Some(input.code)
        } else {
            None
        }
    });

    let peek = crate::symbols::build_symbol_peek_info_with_source(
        input.symbol_name,
        definition.as_ref(),
        def_source_override,
        macro_eval.as_ref(),
        lsp_hover.as_deref(),
        input.abi,
        &defines,
        ws_root,
        proj_root,
        Some(input.code),
        input.peer_code,
    );

    ResolveSymbolOutput {
        definition,
        macro_eval,
        hover_text: lsp_hover,
        peek,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_virtual_snippet_with_only_missing_standard_headers() {
        let code = "uint32_t foo(size_t n) { return (uint32_t)n; }\n";
        let wrapped = wrap_virtual_c_snippet(code);
        assert_eq!(wrapped.preamble_lines, 3);
        assert!(wrapped.code.starts_with("#include <stdint.h>\n#include <stdbool.h>\n#include <stddef.h>\n"));
        assert!(wrapped.code.ends_with(code));

        let with_stdint = "#include <stdint.h>\nuint32_t x;\n";
        let wrapped2 = wrap_virtual_c_snippet(with_stdint);
        assert_eq!(wrapped2.preamble_lines, 2);
        assert!(!wrapped2.code.starts_with("#include <stdint.h>\n#include <stdint.h>"));
    }

    #[test]
    fn remaps_virtual_inactive_regions_dropping_preamble_lines() {
        let raw = vec![
            InactiveRegion {
                start_line: 1,
                end_line: 2,
                condition: String::new(),
            },
            InactiveRegion {
                start_line: 5,
                end_line: 7,
                condition: "#if 0".to_string(),
            },
        ];
        let remapped = remap_virtual_inactive_regions(raw, 3, 6);
        assert_eq!(remapped.len(), 1);
        assert_eq!((remapped[0].start_line, remapped[0].end_line), (2, 4));
    }

    #[test]
    fn standalone_scope_resolves_peer_macros_structs_sibling_includes_and_shared_sysinc() {
        let base = std::env::temp_dir().join(format!(
            "emde_standalone_scope_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let doc_dir = base.join("doc");
        let sysinc_dir = base.join("app_cache").join("sysinc");
        std::fs::create_dir_all(&doc_dir).unwrap();
        std::fs::write(
            doc_dir.join("spd_fpga.h"),
            "/* Speed FPGA registers */\n#define SPD_HW_REV 0x10U\n",
        )
        .unwrap();
        let sysinc = crate::project::ensure_shared_sysinc_dir(&sysinc_dir).unwrap();
        let sysinc_dirs = vec![sysinc.to_string_lossy().replace('\\', "/")];

        let peer_block = r#"
#define SPD_FPGA_BASE       (0x60010000UL)
#define SPD_STAT_VALID_BIT  (1UL << 16)
#define ENABLE_HIGH_PREC    1
typedef struct {
    uint32_t gate_ms;
    uint32_t detect_cnt;
} SpdFrame_t;
"#;
        let active_block = r#"#include <stdint.h>
#include "spd_fpga.h"
void read_spd(SpdFrame_t *f) {
    uint32_t base = SPD_FPGA_BASE;
    uint32_t mask = SPD_STAT_VALID_BIT;
    f->gate_ms = 1000U;
#ifdef ENABLE_HIGH_PREC
    f->detect_cnt = base + mask;
#else
    f->detect_cnt = 0;
#endif
}
"#;
        let abi = AbiSpec {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: None,
        };
        let scope = AnalysisScope::StandaloneDocument {
            doc_dir: Some(&doc_dir),
            system_include_dirs: &sysinc_dirs,
        };

        // 1. Cross-block macro from peer_code resolves & expands cleanly
        let base_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "SPD_FPGA_BASE",
            code: active_block,
            peer_code: Some(peer_block),
            language: "c",
            rel_path: None,
            line: Some(4),
            col: Some(21),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(
            base_res.macro_eval.as_ref().and_then(|m| m.numeric_value),
            Some(0x6001_0000)
        );
        assert_eq!(
            base_res.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("当前文档")
        );

        // 2. Shared app sysinc resolves `#include <stdint.h>` AND `uint32_t`
        let stdint_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "<stdint.h>",
            code: active_block,
            peer_code: Some(peer_block),
            language: "c",
            rel_path: None,
            line: Some(1),
            col: Some(11),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(
            stdint_res.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("sysinc/stdint.h")
        );

        let u32_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "uint32_t",
            code: active_block,
            peer_code: Some(peer_block),
            language: "c",
            rel_path: None,
            line: Some(4),
            col: Some(5),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(
            u32_res.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("sysinc/stdint.h")
        );

        // 3. O(1) sibling header `#include "spd_fpga.h"` resolves via `doc_dir` without disk scan
        let sib_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "\"spd_fpga.h\"",
            code: active_block,
            peer_code: Some(peer_block),
            language: "c",
            rel_path: None,
            line: Some(2),
            col: Some(11),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(
            sib_res.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("spd_fpga.h")
        );

        // 4. Struct field offset & `#ifdef ENABLE_HIGH_PREC` dimming honor `peer_code`
        let field_res = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "detect_cnt",
            code: active_block,
            peer_code: Some(peer_block),
            language: "c",
            rel_path: None,
            line: Some(8),
            col: Some(8),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: true,
        });
        assert_eq!(
            field_res.peek.as_ref().and_then(|p| p.meta_right.as_deref()),
            Some("+0x04")
        );

        let sem = analyze_semantics(scope, active_block, Some(peer_block), "c", None, &abi, false);
        assert_eq!(sem.inactive_regions.len(), 1);
        assert_eq!(sem.inactive_regions[0].start_line, 10);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_anchored_file_outside_project_root_via_anchor_local_tu() {
        let base = std::env::temp_dir().join(format!(
            "emde_anchor_tu_scope_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);

        // Multi-subproject workspace: projectRoot points to `03_National` (lowercase `key_t` / `KEY_TIME_LONG 2000`),
        // while Markdown anchors a code block to sibling `01_Provincial/Core/Src/key.c` (with `../Inc/key.h`).
        let nat_inc = base.join("firmware/03_National/Core/Inc");
        let nat_src = base.join("firmware/03_National/Core/Src");
        let prov_inc = base.join("firmware/01_Provincial/Core/Inc");
        let prov_src = base.join("firmware/01_Provincial/Core/Src");
        std::fs::create_dir_all(&nat_inc).unwrap();
        std::fs::create_dir_all(&nat_src).unwrap();
        std::fs::create_dir_all(&prov_inc).unwrap();
        std::fs::create_dir_all(&prov_src).unwrap();

        std::fs::write(
            nat_src.join("bsp.c"),
            "#define KEY_TIME_LONG 2000\ntypedef struct { uint32_t timer; uint8_t state; } key_t;\nvolatile key_t key[4];\nuint32_t HAL_GetTick(void) { return 0; }\n",
        )
        .unwrap();

        std::fs::write(
            prov_inc.join("key.h"),
            r#"#ifndef __KEY_H
#define __KEY_H
#define KEY_MODE_DOUBLE_CLICK 0
#define KEY_TIME_LONG 1000
typedef enum {
    S0_IDLE = 0,
    S1_HELD,
    S4_LONG_HELD,
} KeyState_t;
typedef struct {
    uint8_t LastHold:1, Hold:1, Down:1, Up:1, Single:1, Double:1, Long:1, Repeat:1;
    KeyState_t State;
    uint32_t Timer;
} Key_t;
extern volatile Key_t Key[4];
#endif
"#,
        )
        .unwrap();

        let key_c = r#"#include "key.h"

volatile Key_t Key[4];

void Key_Scan() {
    Key[0].Hold = 1;
    for(int i=0;i<4;i++) {
        Key[i].LastHold = Key[i].Hold;
    }
}

void Key_Driver() {
    for(int i=0;i<4;i++) {
        switch(Key[i].State) {
            case S0_IDLE:
                if(Key[i].Hold) {
                    Key[i].Timer = HAL_GetTick();
                    Key[i].State = S1_HELD;
                }
                break;
            case S1_HELD:
#if KEY_MODE_DOUBLE_CLICK == 1
                Key[i].Timer = HAL_GetTick();
#else
                Key[i].Single = 1;
#endif
                if(HAL_GetTick() - Key[i].Timer > KEY_TIME_LONG) {
                    Key[i].Long = 1;
                    Key[i].Timer = HAL_GetTick();
                    Key[i].State = S4_LONG_HELD;
                }
                break;
        }
    }
}
"#;
        std::fs::write(prov_src.join("key.c"), key_c).unwrap();

        let proj_root = base.join("firmware/03_National");
        let compile_info = ProjectCompileInfo::default();
        let abi = AbiSpec {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: None,
        };
        let scope = AnalysisScope::Workspace {
            workspace_root: &base,
            project_root: Some(&proj_root),
            compile_info: &compile_info,
            clangd: None,
        };
        let anchor_rel = "firmware/01_Provincial/Core/Src/key.c";
        let key_scan_snippet = "void Key_Scan() {\n    Key[0].Hold = 1;\n    for(int i=0;i<4;i++) {\n        Key[i].LastHold = Key[i].Hold;\n    }\n}";
        let key_driver_snippet = key_c.split("void Key_Driver()").nth(1).map(|rest| format!("void Key_Driver(){rest}")).unwrap();

        // 1. Key[0] AND Key[i] BOTH resolve to `key.c:3` (`volatile Key_t Key[4];`)
        let key0 = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "Key",
            code: key_scan_snippet,
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(2),
            col: Some(5),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(5),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(key0.definition.as_ref().map(|d| d.rel_path.as_str()), Some(anchor_rel));
        assert_eq!(key0.definition.as_ref().map(|d| d.start_line), Some(3));

        // 2. Key[0].Hold resolves to `Key_t.Hold` in sibling `../Inc/key.h`
        let hold = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "Hold",
            code: key_scan_snippet,
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(2),
            col: Some(12),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(5),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(hold.definition.as_ref().map(|d| d.name.as_str()), Some("Key_t.Hold"));
        assert_eq!(
            hold.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/01_Provincial/Core/Inc/key.h")
        );

        // 3. `Key_t` on line 3 of `key.c` resolves to `typedef struct ... Key_t` in `key.h`
        let key_t = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "Key_t",
            code: key_c,
            peer_code: None,
            language: "c",
            rel_path: Some(anchor_rel),
            line: Some(3),
            col: Some(10),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(1),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(key_t.definition.as_ref().map(|d| d.kind.as_str()), Some("struct"));
        assert_eq!(
            key_t.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/01_Provincial/Core/Inc/key.h")
        );

        // 4. `S1_HELD` enum resolves & evaluates to `1` from `key.h`
        let s1 = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "S1_HELD",
            code: &key_driver_snippet,
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(7),
            col: Some(36),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(12),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            s1.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/01_Provincial/Core/Inc/key.h")
        );
        assert_eq!(s1.macro_eval.as_ref().and_then(|m| m.numeric_value), Some(1));

        // 5. `KEY_MODE_DOUBLE_CLICK` resolves to `key.h` (`0`), and `KEY_TIME_LONG` resolves to
        //    `key.h` (`1000`) instead of `03_National/bsp.c` (`2000`).
        let mode_macro = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "KEY_MODE_DOUBLE_CLICK",
            code: &key_driver_snippet,
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(11),
            col: Some(5),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(12),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            mode_macro.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/01_Provincial/Core/Inc/key.h")
        );
        assert_eq!(mode_macro.macro_eval.as_ref().and_then(|m| m.numeric_value), Some(0));

        let long_macro = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "KEY_TIME_LONG",
            code: &key_driver_snippet,
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(16),
            col: Some(51),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(12),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            long_macro.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/01_Provincial/Core/Inc/key.h")
        );
        assert_eq!(long_macro.macro_eval.as_ref().and_then(|m| m.numeric_value), Some(1000));

        // 6. `Key[i].Long`, `Key[i].Timer`, `Key[i].State` resolve to `Key_t` fields in `key.h`
        for (field, line_no) in [("Long", 17usize), ("Timer", 18usize), ("State", 19usize)] {
            let line_str = key_driver_snippet.lines().nth(line_no - 1).unwrap();
            let col = line_str.find(field).unwrap() + 1;
            let res = resolve_symbol(ResolveSymbolInput {
                scope,
                symbol_name: field,
                code: &key_driver_snippet,
                peer_code: None,
                language: "c",
                rel_path: None,
                line: Some(line_no),
                col: Some(col),
                anchor_src: Some(anchor_rel),
                anchor_start_line: Some(12),
                abi: &abi,
                include_context_lines: false,
            });
            assert_eq!(
                res.definition.as_ref().map(|d| d.name.as_str()),
                Some(format!("Key_t.{field}").as_str()),
                "field {field} should resolve to Key_t.{field}"
            );
        }

        // 7. Shared HAL symbol `HAL_GetTick` STILL resolves from `projectRoot`!
        let hal = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "HAL_GetTick",
            code: &key_driver_snippet,
            peer_code: None,
            language: "c",
            rel_path: None,
            line: Some(6),
            col: Some(36),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(12),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            hal.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/03_National/Core/Src/bsp.c")
        );

        // 8. `#include "key.h"` inside `key.c` resolves to sibling `../Inc/key.h`
        let inc = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "\"key.h\"",
            code: key_c,
            peer_code: None,
            language: "c",
            rel_path: Some(anchor_rel),
            line: Some(1),
            col: Some(10),
            anchor_src: Some(anchor_rel),
            anchor_start_line: Some(1),
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            inc.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("firmware/01_Provincial/Core/Inc/key.h")
        );

        // 9. `#if KEY_MODE_DOUBLE_CLICK == 1` dims the inactive `#if` branch using `key.h`
        let sem = analyze_semantics_with_anchor(
            scope,
            &key_driver_snippet,
            None,
            "c",
            None,
            Some(anchor_rel),
            &abi,
            false,
        );
        assert_eq!(sem.inactive_regions.len(), 1);
        assert_eq!(sem.inactive_regions[0].start_line, 12);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_all_declarators_in_comma_separated_declarations_and_typedefs() {
        let abi = AbiSpec {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: None,
        };
        let scope = AnalysisScope::StandaloneDocument {
            doc_dir: None,
            system_include_dirs: &[],
        };
        let snippet = "int oldPwd[3], newPwd[3];\n/* note */\nif (sscanf((char *)rxBuf, \"%s-%s\", oldPwd, newPwd) == 2) { }\n";

        // Both the 1st declarator (`oldPwd`) and 2nd declarator (`newPwd`) must resolve in snippet
        for sym in ["oldPwd", "newPwd"] {
            let line3 = snippet.lines().nth(2).unwrap();
            let col = line3.find(sym).unwrap() + 1;
            let res = resolve_symbol(ResolveSymbolInput {
                scope,
                symbol_name: sym,
                code: snippet,
                peer_code: None,
                language: "c",
                rel_path: None,
                line: Some(3),
                col: Some(col),
                anchor_src: None,
                anchor_start_line: None,
                abi: &abi,
                include_context_lines: false,
            });
            assert_eq!(res.definition.as_ref().map(|d| d.name.as_str()), Some(sym));
            assert_eq!(res.definition.as_ref().map(|d| d.start_line), Some(1));
            assert!(res.peek.is_some(), "peek should exist for {sym}");
        }

        // Peer block referencing `&newPwd[0]` + multi-declarator typedef in peer block
        let peer = "typedef uint8_t ByteAlias_t, *BytePtr_t;\nint oldPwd[3], newPwd[3];\n";
        let next_block = "BytePtr_t p;\nif (sscanf((char *)rxBuf, \"%1d\", &newPwd[0]) == 1) {}\n";
        let peer_new_pwd = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "newPwd",
            code: next_block,
            peer_code: Some(peer),
            language: "c",
            rel_path: None,
            line: Some(2),
            col: Some(35),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            peer_new_pwd.definition.as_ref().map(|d| d.rel_path.as_str()),
            Some("当前文档")
        );
        let peer_typedef = resolve_symbol(ResolveSymbolInput {
            scope,
            symbol_name: "BytePtr_t",
            code: next_block,
            peer_code: Some(peer),
            language: "c",
            rel_path: None,
            line: Some(1),
            col: Some(1),
            anchor_src: None,
            anchor_start_line: None,
            abi: &abi,
            include_context_lines: false,
        });
        assert_eq!(
            peer_typedef.definition.as_ref().map(|d| d.kind.as_str()),
            Some("typedef")
        );
    }

    #[test]
    fn markdown_header_guard_and_local_ifndef_defaults_never_self_dim_or_collide_with_workspace() {
        let abi = AbiSpec {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: None,
        };
        let app_h_block = r#"#ifndef APP_H
#define APP_H

#include "main.h"

#ifndef MAX_BUF
#define MAX_BUF 8
#endif

typedef struct {
    uint32_t count;
    uint8_t buf[MAX_BUF];
} SysData_t;

void App_Init(void);
void App_Loop(void);

#endif
"#;

        // 1. Standalone Markdown document: `#ifndef APP_H` and `#ifndef MAX_BUF` must stay active,
        //    AND `SysData_t` struct layout must still resolve `MAX_BUF == 8` (4 + 8 = 12 bytes).
        let standalone = AnalysisScope::StandaloneDocument {
            doc_dir: None,
            system_include_dirs: &[],
        };
        let sem_standalone =
            analyze_semantics(standalone, app_h_block, None, "c", None, &abi, false);
        assert!(
            sem_standalone.inactive_regions.is_empty(),
            "expected no inactive regions, got {:?}",
            sem_standalone.inactive_regions
        );
        assert_eq!(sem_standalone.struct_layouts.len(), 1);
        assert_eq!(sem_standalone.struct_layouts[0].total_size, 12);

        // 2. Full Workspace where `Core/Inc/app.h` already exists on disk AND peer_code also defines `APP_H`:
        let dir = tempfile::tempdir().unwrap();
        let inc_dir = dir.path().join("Core/Inc");
        std::fs::create_dir_all(&inc_dir).unwrap();
        std::fs::write(inc_dir.join("app.h"), app_h_block).unwrap();
        let compile_info = ProjectCompileInfo::default();
        let ws_scope = AnalysisScope::Workspace {
            workspace_root: dir.path(),
            project_root: None,
            compile_info: &compile_info,
            clangd: None,
        };
        let peer_h = "#ifndef APP_H\n#define APP_H\nvoid Old_Init(void);\n#endif\n";
        let sem_ws = analyze_semantics(
            ws_scope,
            app_h_block,
            Some(peer_h),
            "c",
            None,
            &abi,
            false,
        );
        assert!(
            sem_ws.inactive_regions.is_empty(),
            "header guard must stay active even when workspace Core/Inc/app.h & peer block define APP_H, got {:?}",
            sem_ws.inactive_regions
        );

        // 3. When CLI `-DMAX_BUF=16` genuinely overrides `MAX_BUF`, the header guard STILL stays
        //    active while `#ifndef MAX_BUF` accurately dims line 7 (`#define MAX_BUF 8`)!
        let mut cli_info = ProjectCompileInfo::default();
        cli_info
            .defines
            .push(("MAX_BUF".to_string(), "16".to_string()));
        let cli_scope = AnalysisScope::Workspace {
            workspace_root: dir.path(),
            project_root: None,
            compile_info: &cli_info,
            clangd: None,
        };
        let sem_cli = analyze_semantics(cli_scope, app_h_block, None, "c", None, &abi, false);
        assert_eq!(sem_cli.inactive_regions.len(), 1);
        assert_eq!(
            (
                sem_cli.inactive_regions[0].start_line,
                sem_cli.inactive_regions[0].end_line
            ),
            (7, 7)
        );
    }
}
