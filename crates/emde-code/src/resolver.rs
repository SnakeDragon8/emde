use crate::cache::get_or_load_file;
use crate::clangd::ClangdClient;
use crate::layout::{compute_struct_layouts, AbiSpec, StructLayout};
use crate::macros::{
    collect_defines_for_scope, evaluate_enum_constant_in_scope, evaluate_macro, file_predefines,
    find_inactive_regions, parse_defines_from_source, InactiveRegion, MacroEvalResult,
};
use crate::project::{virtual_snippet_path, ProjectCompileInfo};
use crate::symbols::{
    build_context_lines, build_header_lookup_result_in_scope, build_symbol_peek_info_in_scope,
    classify_symbol_path_in_scope, enrich_definition_span, find_include_in_scope,
    find_symbol_in_scope, is_asm_lang, is_linker_lang, parse_include_symbol_name,
    resolve_code_anchor_path_in_scope, SymbolLocation, SymbolOrigin, SymbolPeekInfo,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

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
/// real file OR virtual C/C++ snippet via `clangd`, falling back cleanly to static preprocessor.
#[allow(clippy::too_many_arguments)]
pub fn resolve_inactive_regions(
    workspace_root: &Path,
    project_root: Option<&Path>,
    compile_info: &ProjectCompileInfo,
    clangd: Option<&ClangdClient>,
    file_path: Option<&Path>,
    language: &str,
    code: &str,
    defines: &HashMap<String, crate::macros::MacroDef>,
) -> Vec<InactiveRegion> {
    let lang_l = if is_cpp_lang(language) { "cpp" } else { "c" };
    if let Some(client) = clangd {
        if let Some(path) = file_path {
            if let Some(regions) = client.inactive_regions(path, lang_l, code) {
                return regions;
            }
        } else if !code.trim().is_empty() {
            let vpath = virtual_snippet_path(
                workspace_root,
                project_root,
                compile_info,
                is_cpp_lang(language),
            );
            let wrapped = wrap_virtual_c_snippet_with_headers(code, &compile_info.default_headers);
            let raw_regions = client.with_virtual_tu_lock(|| {
                client.inactive_regions(&vpath, lang_l, &wrapped.code)
            });
            if let Some(raw_regions) = raw_regions {
                let line_count = code.lines().count();
                return remap_virtual_inactive_regions(
                    raw_regions,
                    wrapped.preamble_lines,
                    line_count,
                );
            }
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

    let mut defines = collect_defines_for_scope(
        scope.workspace_root(),
        scope.project_root(),
        scope.cli_defines(),
        peer_code,
        rel_path.is_none().then_some(code),
    );
    if let Some(path) = rel_path {
        defines = file_predefines(defines, path);
    }

    let inactive_regions = match scope {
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
        AnalysisScope::StandaloneDocument { .. } => find_inactive_regions(code, &defines),
    };

    if let Some(path) = rel_path {
        if code.contains("define") {
            parse_defines_from_source(code, Some(path), Arc::make_mut(&mut defines));
        }
    }
    let struct_layouts = compute_struct_layouts(code, abi, &defines);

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
    preamble_lines: usize,
    whole_real_file: bool,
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
            preamble_lines: 0,
            whole_real_file: whole_file,
        });
    }

    // 1B: Unanchored Markdown C/C++ snippet -> in-memory Virtual Translation Unit
    if input.code.trim().is_empty() {
        return None;
    }
    let vpath = virtual_snippet_path(
        workspace_root,
        project_root,
        compile_info,
        is_cpp_lang(input.language),
    );
    let wrapped = wrap_virtual_c_snippet_with_headers(input.code, &compile_info.default_headers);
    let abs_line0 = wrapped.preamble_lines + line.saturating_sub(1);
    Some(ClangdTargetDoc {
        path: vpath,
        lang_id,
        full_src: wrapped.code,
        abs_line0,
        col0,
        is_virtual: true,
        preamble_lines: wrapped.preamble_lines,
        whole_real_file: false,
    })
}

/// Two-layer Route B symbol resolver unified across Workspace & StandaloneDocument scopes:
/// - **Layer 1 (Language Frontend)**:
///   - `#include` headers resolved via `clangd` (in Workspace) + `doc_dir` O(1) probes + `include_dirs`/`system_include_dirs` (including shared app `sysinc/`).
///   - C/C++ resolved via `clangd` for BOTH real/anchored files AND unanchored Markdown C/C++ blocks (VTU) when in a workspace.
///   - ASM / Linker Script files skip `clangd` (architectural boundary: handled by ASM/LD frontend).
/// - **Layer 2 (Unified Symbol Graph & Document-Coherent Static Engine)**:
///   - Upgrades `clangd` forward prototypes (`declaration`) and pure `extern` declarations to true `.c`/`.S`/`.ld` definitions.
///   - Unifies current-block locals, project symbols (Workspace), current snippet, same-document peer C/C++ blocks, and shared `sysinc/`.
pub fn resolve_symbol(input: ResolveSymbolInput<'_>) -> ResolveSymbolOutput {
    let mut lsp_hover: Option<String> = None;
    let mut lsp_def: Option<SymbolLocation> = None;

    let ws_root = input.scope.workspace_root();
    let proj_root = input.scope.project_root();
    let doc_dir = input.scope.doc_dir();
    let inc_dirs = input.scope.include_dirs();
    let sysinc_dirs = input.scope.system_include_dirs();
    let clangd = input.scope.clangd();

    let anchor_file_entry = input.anchor_src.and_then(|src_rel| {
        let resolved =
            resolve_code_anchor_path_in_scope(ws_root, proj_root, doc_dir, sysinc_dirs, src_rel)?;
        get_or_load_file(&resolved)
    });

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
                        client.with_virtual_tu_lock(|| {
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
                    client.with_virtual_tu_lock(|| {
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

    // === Layer 2: Unified Symbol Graph & Document-Coherent Static Engine ===
    let defines: Arc<HashMap<String, crate::macros::MacroDef>> = collect_defines_for_scope(
        ws_root,
        proj_root,
        input.scope.cli_defines(),
        input.peer_code,
        Some(input.code),
    );
    let skip_enum_scan = lsp_def.as_ref().is_some_and(|d| {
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
                | "local"
        )
    });
    let macro_eval = evaluate_macro(input.symbol_name, &defines).or_else(|| {
        if skip_enum_scan {
            None
        } else {
            evaluate_enum_constant_in_scope(
                ws_root,
                proj_root,
                input.symbol_name,
                &defines,
                input.peer_code,
                Some(input.code),
            )
        }
    });

    let is_upgradeable_forward_decl = |d: &SymbolLocation| -> bool {
        if d.kind == "declaration" {
            return true;
        }
        d.kind == "variable"
            && d.signature.trim_start().starts_with("extern ")
            && !d.signature.contains('=')
    };

    let definition = match lsp_def {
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
                None,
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
            upgraded.or(lsp_def)
        }
        other => other.or_else(|| {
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
                input.anchor_src,
                resolved_anchor_start_line,
                inc_dirs,
                sysinc_dirs,
            )
        }),
    };

    let peek = build_symbol_peek_info_in_scope(
        input.symbol_name,
        definition.as_ref(),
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
}
