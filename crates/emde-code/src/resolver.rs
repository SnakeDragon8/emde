use crate::cache::get_or_load_file;
use crate::clangd::ClangdClient;
use crate::layout::AbiSpec;
use crate::macros::{
    collect_project_defines_shared, evaluate_enum_constant, evaluate_macro, find_inactive_regions,
    InactiveRegion, MacroEvalResult,
};
use crate::project::{virtual_snippet_path, ProjectCompileInfo};
use crate::symbols::{
    build_context_lines, build_header_lookup_result_with_sysinc, build_symbol_peek_info,
    enrich_definition_span, find_include_in_project_with_sysinc, find_symbol_in_project_with_dirs,
    format_symbol_rel_path, is_asm_lang, is_linker_lang, parse_include_symbol_name,
    resolve_code_anchor_path, SymbolLocation, SymbolPeekInfo,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSymbolOutput {
    pub definition: Option<SymbolLocation>,
    pub macro_eval: Option<MacroEvalResult>,
    pub hover_text: Option<String>,
    pub peek: Option<SymbolPeekInfo>,
}

pub struct ResolveSymbolInput<'a> {
    pub workspace_root: &'a Path,
    pub project_root: Option<&'a Path>,
    pub compile_info: &'a ProjectCompileInfo,
    pub clangd: Option<&'a ClangdClient>,
    pub symbol_name: &'a str,
    pub code: &'a str,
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

/// Prepare an unanchored Markdown C/C++ snippet for `clangd` as an in-memory Virtual Translation Unit.
/// Injects ONLY missing minimal standard headers (`<stdint.h>`, `<stdbool.h>`, `<stddef.h>`) so
/// standalone doc snippets resolve standard scalar types (`uint32_t`, `size_t`, `bool`) through
/// the exact same compiler/sysinc context as real `.c` files, while tracking exact line offsets.
pub fn wrap_virtual_c_snippet(code: &str) -> VirtualSnippetDoc {
    let mut preamble = String::new();
    let mut preamble_lines = 0usize;
    for header in ["stdint.h", "stdbool.h", "stddef.h"] {
        if !has_header_include(code, header) {
            preamble.push_str(&format!("#include <{header}>\n"));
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

fn normalize_path_key(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let stripped = s.strip_prefix("//?/").unwrap_or(&s);
    if cfg!(windows) {
        stripped.to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    normalize_path_key(a) == normalize_path_key(b)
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
            let wrapped = wrap_virtual_c_snippet(code);
            if let Some(raw_regions) = client.inactive_regions(&vpath, lang_l, &wrapped.code) {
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
    let (line, col) = (input.line?, input.col?);
    let lang_id = if is_cpp_lang(input.language) { "cpp" } else { "c" };
    let col0 = col.saturating_sub(1);

    // 1A: Anchored / real source file (including read-only `sysinc/` or `toolchain/` headers)
    if let Some(src_rel) = input.anchor_src {
        let target_file = resolve_code_anchor_path(
            input.workspace_root,
            &input.compile_info.system_include_dirs,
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
        input.workspace_root,
        input.project_root,
        input.compile_info,
        is_cpp_lang(input.language),
    );
    let wrapped = wrap_virtual_c_snippet(input.code);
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

/// Two-layer Route B symbol resolver:
/// - **Layer 1 (Language Frontend)**:
///   - `#include` headers resolved via `clangd` (real or virtual TU) + configured `include_dirs`/`system_include_dirs`.
///   - C/C++ resolved via `clangd` for BOTH real/anchored files AND unanchored Markdown C/C++ blocks (VTU).
///   - ASM / Linker Script files skip `clangd` (architectural boundary: handled by ASM/LD frontend).
/// - **Layer 2 (Linker-Level Workspace Symbol Graph & Unified Static Fallback)**:
///   - Upgrades `clangd` forward prototypes (`declaration`) and pure `extern` declarations (e.g. linker symbols
///     `extern uint32_t _estack;` or `.S` assembly symbols) to their true `.c`/`.S`/`.ld` definitions.
///   - Resolves cross-language calls (ASM -> C/LD, inline-asm -> C/LD, unanchored C -> project symbols)
///     and unified `include_dirs` + `system_include_dirs` headers when `clangd` is unavailable.
pub fn resolve_symbol(input: ResolveSymbolInput<'_>) -> ResolveSymbolOutput {
    let mut lsp_hover: Option<String> = None;
    let mut lsp_def: Option<SymbolLocation> = None;

    let anchor_file_entry = input.anchor_src.and_then(|src_rel| {
        let resolved = resolve_code_anchor_path(
            input.workspace_root,
            &input.compile_info.system_include_dirs,
            src_rel,
        )?;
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

    let use_clangd = input.clangd.is_some()
        && is_c_family_lang(input.language)
        && !is_asm_lang(input.language)
        && !is_linker_lang(input.language);

    // === Dispatch 0: Dedicated `#include "..."` / `#include <...>` header resolution ===
    if let Some((header_path, _is_system)) = parse_include_symbol_name(input.symbol_name) {
        let mut resolved_header: Option<(SymbolLocation, SymbolPeekInfo)> = None;
        if use_clangd {
            if let Some(client) = input.clangd {
                if let Some(target) = prepare_clangd_target(
                    &input,
                    anchor_file_entry.as_ref().map(|e| e.content.as_str()),
                    resolved_anchor_start_line,
                ) {
                    if let Ok(uri) =
                        client.sync_document(&target.path, target.lang_id, &target.full_src)
                    {
                        if let Some(def) = client.definition(&uri, target.abs_line0, target.col0) {
                            let def_path = PathBuf::from(&def.file_path);
                            if !target.is_virtual || !same_path(&def_path, &target.path) {
                                if let Some(def_cached) = get_or_load_file(&def_path) {
                                    resolved_header = Some(build_header_lookup_result_with_sysinc(
                                        input.workspace_root,
                                        input.project_root,
                                        &input.compile_info.system_include_dirs,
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
        }
        let resolved_header = resolved_header.or_else(|| {
            find_include_in_project_with_sysinc(
                input.workspace_root,
                input.project_root,
                &input.compile_info.include_dirs,
                &input.compile_info.system_include_dirs,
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

    // === Layer 1: C/C++ Frontend (`clangd` — real file OR virtual snippet TU) ===
    if use_clangd {
        if let Some(client) = input.clangd {
            if let Some(target) = prepare_clangd_target(
                &input,
                anchor_file_entry.as_ref().map(|e| e.content.as_str()),
                resolved_anchor_start_line,
            ) {
                if let Ok(uri) =
                    client.sync_document(&target.path, target.lang_id, &target.full_src)
                {
                    let (raw_def, raw_hover) =
                        client.definition_and_hover(&uri, target.abs_line0, target.col0);
                    lsp_hover = raw_hover.map(|h| h.contents);
                    if let Some(def) = raw_def {
                        let def_path = PathBuf::from(&def.file_path);
                        if target.is_virtual && same_path(&def_path, &target.path) {
                            // Map definition inside virtual snippet back to user's original snippet lines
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
                                lsp_def = Some(SymbolLocation {
                                    name: resolved_name,
                                    kind: resolved_kind,
                                    file_path: "<current-snippet>".to_string(),
                                    rel_path: "当前代码块".to_string(),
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
                            let def_text = if target.whole_real_file && same_path(&def_path, &target.path) {
                                target.full_src.as_str()
                            } else {
                                def_cached.content.as_str()
                            };
                            let rel = format_symbol_rel_path(
                                input.workspace_root,
                                input.project_root,
                                &input.compile_info.system_include_dirs,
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

    // === Layer 2: Linker-Level Workspace Symbol Graph & Unified Static Fallback ===
    let defines: Arc<HashMap<String, crate::macros::MacroDef>> = collect_project_defines_shared(
        input.workspace_root,
        input.project_root,
        &input.compile_info.defines,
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
            evaluate_enum_constant(
                input.workspace_root,
                input.project_root,
                input.symbol_name,
                &defines,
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
            let upgraded = find_symbol_in_project_with_dirs(
                input.workspace_root,
                input.project_root,
                input.symbol_name,
                None,
                input.language,
                None,
                None,
                None,
                None,
                &input.compile_info.include_dirs,
                &input.compile_info.system_include_dirs,
            )
            .filter(|cand| {
                // Accept real C/C++ implementation, ASM label/function, or Linker Script symbol
                matches!(cand.kind.as_str(), "function" | "label" | "linker_symbol")
                    || (cand.kind == "variable"
                        && (!cand.signature.trim_start().starts_with("extern ")
                            || cand.signature.contains('=')))
            });
            upgraded.or(lsp_def)
        }
        other => other.or_else(|| {
            find_symbol_in_project_with_dirs(
                input.workspace_root,
                input.project_root,
                input.symbol_name,
                Some(input.code),
                input.language,
                input.line,
                input.col,
                input.anchor_src,
                resolved_anchor_start_line,
                &input.compile_info.include_dirs,
                &input.compile_info.system_include_dirs,
            )
        }),
    };

    let peek = build_symbol_peek_info(
        input.symbol_name,
        definition.as_ref(),
        macro_eval.as_ref(),
        lsp_hover.as_deref(),
        input.abi,
        &defines,
        input.workspace_root,
        input.project_root,
        Some(input.code),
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
}
