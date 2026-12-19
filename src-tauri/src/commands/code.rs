use crate::state::{
    current_config, current_root, ensure_compile_info_cached, get_or_start_clangd, has_clangd,
    resolve_project_root, AppState,
};
use emde_code::cache::{get_or_load_file, invalidate_workspace, with_validation_scope};
use emde_code::clangd::{probe_clangd_status, ClangdStatus};
use emde_code::fold::{get_code_folds as ts_get_folds, FoldRange};
use emde_code::highlight::{
    highlight_code as ts_highlight, highlight_code_with_anchor as ts_highlight_with_anchor,
    HighlightSpan,
};
use emde_code::layout::{compute_struct_layouts, AbiSpec, StructLayout};
use emde_code::macros::{
    collect_project_defines_shared, evaluate_enum_constant, evaluate_macro, file_predefines,
    find_inactive_regions, parse_defines_from_source, InactiveRegion, MacroEvalResult,
};
use emde_code::project::ProjectCompileInfo;
use emde_code::symbols::{
    build_context_lines, build_header_lookup_result, build_symbol_peek_info,
    enrich_definition_span, find_include_in_project, find_symbol_in_project_at,
    list_project_symbols, parse_include_symbol_name, SymbolLocation, SymbolPeekInfo, SymbolSummary,
};
use emde_core::fs::resolve_within_workspace;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSemanticsResult {
    inactive_regions: Vec<InactiveRegion>,
    struct_layouts: Vec<StructLayout>,
    engine_mode: String, // "clangd" | "static-fallback"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLookupResult {
    definition: Option<SymbolLocation>,
    macro_eval: Option<MacroEvalResult>,
    hover_text: Option<String>,
    peek: Option<SymbolPeekInfo>,
}

#[tauri::command]
pub async fn highlight_code(
    app: AppHandle,
    language: String,
    code: String,
    anchor_src: Option<String>,
    anchor_start_line: Option<usize>,
) -> Vec<HighlightSpan> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(ref src_rel) = anchor_src {
            let state = app.state::<AppState>();
            if let Ok(root) = current_root(&state) {
                if let Some(cached) = get_or_load_file(&root.join(src_rel)) {
                    return ts_highlight_with_anchor(
                        &language,
                        &code,
                        Some(cached.content.as_str()),
                        anchor_start_line,
                    );
                }
            }
        }
        ts_highlight(&language, &code)
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub async fn get_code_folds(language: String, code: String) -> Vec<FoldRange> {
    tauri::async_runtime::spawn_blocking(move || ts_get_folds(&language, &code))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_hw_status() -> emde_hw::HwEngineStatus {
    emde_hw::engine_status()
}

#[tauri::command]
pub async fn ensure_code_project(app: AppHandle) -> Result<ProjectCompileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        let proj_root = resolve_project_root(&root, &cfg);
        invalidate_workspace(&root);
        if let Some(ref proj) = proj_root {
            invalidate_workspace(proj);
        }
        if let Ok(mut g) = state.compile_info.lock() {
            *g = None;
        }
        Ok(ensure_compile_info_cached(&root, &cfg, &state))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_code_engine_status(app: AppHandle) -> ClangdStatus {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let running = has_clangd(&state);
        probe_clangd_status(running)
    })
    .await
    .unwrap_or_else(|_| ClangdStatus {
        available: false,
        running: false,
        binary_path: None,
        mode: "static-fallback".to_string(),
        message: "Tree-sitter + 静态预处理器引擎".to_string(),
    })
}

#[tauri::command]
pub async fn analyze_code_semantics(
    app: AppHandle,
    code: String,
    language: String,
    rel_path: Option<String>,
    abi_pointer_bits: Option<u8>,
    abi_endian: Option<String>,
    abi_pack: Option<usize>,
    allow_clangd: Option<bool>,
) -> Result<CodeSemanticsResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        let proj_root = resolve_project_root(&root, &cfg);
        let compile_info = ensure_compile_info_cached(&root, &cfg, &state);

        let lang_l = language.trim().to_ascii_lowercase();
        let file = rel_path.as_deref().and_then(|path| resolve_within_workspace(&root, path).ok());
        let client = if allow_clangd.unwrap_or(false) && file.is_some() {
            get_or_start_clangd(&root, &compile_info, &state)
        } else {
            None
        };
        let clangd_running = client.is_some() || has_clangd(&state);
        let is_c_family = matches!(lang_l.as_str(), "c" | "cpp" | "c++" | "h" | "hpp");
        if !is_c_family {
            return Ok(CodeSemanticsResult {
                inactive_regions: Vec::new(),
                struct_layouts: Vec::new(),
                engine_mode: if clangd_running {
                    "clangd".to_string()
                } else {
                    "static-fallback".to_string()
                },
            });
        }

        with_validation_scope(|| {
            let mut defines = collect_project_defines_shared(
                &root,
                proj_root.as_deref(),
                &compile_info.defines,
                rel_path.is_none().then_some(code.as_str()),
            );
            if let Some(path) = rel_path.as_deref() {
                defines = file_predefines(defines, path);
            }
            let inactive_regions = client.as_ref().zip(file.as_ref())
                .and_then(|(client, path)| client.inactive_regions(path, &lang_l, &code))
                .unwrap_or_else(|| find_inactive_regions(&code, &defines));

            let default_abi = cfg.hardware.as_ref().and_then(|h| h.default_abi.as_ref());
            let abi = AbiSpec {
                pointer_bits: abi_pointer_bits
                    .or_else(|| default_abi.map(|a| a.pointer_bits))
                    .unwrap_or(32),
                endian: abi_endian
                    .or_else(|| default_abi.map(|a| a.endian.clone()))
                    .unwrap_or_else(|| "little".to_string()),
                pack: abi_pack,
            };
            if let Some(path) = rel_path.as_deref() {
                if code.contains("define") {
                    parse_defines_from_source(&code, Some(path), std::sync::Arc::make_mut(&mut defines));
                }
            }
            let struct_layouts = compute_struct_layouts(&code, &abi, &defines);

            Ok(CodeSemanticsResult {
                inactive_regions,
                struct_layouts,
                engine_mode: if clangd_running {
                    "clangd".to_string()
                } else {
                    "static-fallback".to_string()
                },
            })
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn find_code_references(
    app: AppHandle,
    symbol: String,
    origin: Option<ReferenceOrigin>,
) -> Result<Vec<emde_code::references::Reference>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        let project = resolve_project_root(&root, &cfg);
        with_validation_scope(|| {
            let locations = origin
                .and_then(|origin| {
                    let path = resolve_within_workspace(&root, &origin.path).ok()?;
                    if !path.canonicalize().ok()?.starts_with(root.canonicalize().ok()?) {
                        return None;
                    }
                    let cached_file = get_or_load_file(&path)?;
                    let source = cached_file.content.as_str();
                    let row = origin.line.checked_sub(1)?;
                    let col = origin.col.checked_sub(1)?;
                    let line = source.lines().nth(row)?;
                    // A stale Markdown anchor must never resolve a substring of another identifier.
                    let mut units = line.encode_utf16();
                    let boundary = |unit: u16| {
                        char::from_u32(unit.into())
                            .is_some_and(|c| c.is_alphanumeric() || c == '_')
                    };
                    if !emde_code::references::valid_symbol(&symbol)
                        || (col > 0 && units.nth(col - 1).is_some_and(boundary))
                        || !units.by_ref().take(symbol.len()).eq(symbol.encode_utf16())
                        || units.next().is_some_and(boundary)
                    {
                        return None;
                    }
                    let info = ensure_compile_info_cached(&root, &cfg, &state);
                    let client = get_or_start_clangd(&root, &info, &state)?;
                    let lang = if origin.path.ends_with(".c") || origin.path.ends_with(".h") {
                        "c"
                    } else {
                        "cpp"
                    };
                    let uri = client.sync_document(&path, lang, source).ok()?;
                    client.references(&uri, row, col)
                })
                .unwrap_or_default();
            Ok(emde_code::references::find_references(
                &root,
                project.as_deref().unwrap_or(&root),
                &symbol,
                &locations,
            ))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
pub struct ReferenceOrigin {
    path: String,
    line: usize,
    col: usize,
}

#[tauri::command]
pub async fn lookup_code_symbol(
    app: AppHandle,
    symbol_name: String,
    code: String,
    language: String,
    rel_path: Option<String>,
    line: Option<usize>,
    col: Option<usize>,
    anchor_src: Option<String>,
    anchor_start_line: Option<usize>,
    allow_clangd: Option<bool>,
    abi_pointer_bits: Option<u8>,
    abi_endian: Option<String>,
    abi_pack: Option<usize>,
) -> Result<SymbolLookupResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        let proj_root = resolve_project_root(&root, &cfg);
        let compile_info = ensure_compile_info_cached(&root, &cfg, &state);

        with_validation_scope(|| {
            let mut lsp_hover: Option<String> = None;
            let mut lsp_def: Option<SymbolLocation> = None;

            // Load anchor source file ONCE through the validated cache instead of twice per lookup.
            let anchor_file_entry = anchor_src
                .as_ref()
                .and_then(|src_rel| get_or_load_file(&root.join(src_rel)));

            // Resolve true anchor line offset in the real source file if the caller didn't supply `anchor_start_line`
            let resolved_anchor_start_line: Option<usize> = anchor_start_line.or_else(|| {
                let full_src = anchor_file_entry.as_ref()?.content.as_str();
                let first_line = code.lines().find(|l| !l.trim().is_empty())?.trim();
                full_src
                    .lines()
                    .position(|l| l.trim() == first_line)
                    .map(|idx| idx + 1)
            });

            // Dedicated `#include "..."` / `#include <...>` header resolution (no references, no macro eval)
            if let Some((header_path, _is_system)) = parse_include_symbol_name(&symbol_name) {
                let mut resolved_header: Option<(SymbolLocation, SymbolPeekInfo)> = None;
                if allow_clangd.unwrap_or(false) {
                    if let Some(client) = get_or_start_clangd(&root, &compile_info, &state) {
                        if let (Some(ref src_rel), Some(l), Some(c)) = (&anchor_src, line, col) {
                            if let Some(ref cached_anchor) = anchor_file_entry {
                                let target_file = root.join(src_rel);
                                let whole_file = rel_path.as_ref() == Some(src_rel);
                                let full_src = if whole_file {
                                    code.as_str()
                                } else {
                                    cached_anchor.content.as_str()
                                };
                                let abs_line0 = resolved_anchor_start_line
                                    .unwrap_or(1)
                                    .saturating_sub(1)
                                    + l.saturating_sub(1);
                                let col0 = c.saturating_sub(1);
                                if let Ok(uri) =
                                    client.sync_document(&target_file, &language, full_src)
                                {
                                    if let Some(def) = client.definition(&uri, abs_line0, col0) {
                                        let def_path = PathBuf::from(&def.file_path);
                                        if let Some(def_cached) = get_or_load_file(&def_path) {
                                            resolved_header = Some(build_header_lookup_result(
                                                &root,
                                                proj_root.as_deref(),
                                                &def_path,
                                                &symbol_name,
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
                    find_include_in_project(
                        &root,
                        proj_root.as_deref(),
                        &compile_info.include_dirs,
                        rel_path.as_deref().or(anchor_src.as_deref()),
                        header_path,
                        &symbol_name,
                    )
                });
                let (definition, peek) = match resolved_header {
                    Some((loc, pk)) => (Some(loc), Some(pk)),
                    None => (None, None),
                };
                return Ok(SymbolLookupResult {
                    definition,
                    macro_eval: None,
                    hover_text: None,
                    peek,
                });
            }

            if allow_clangd.unwrap_or(false) {
                if let Some(client) = get_or_start_clangd(&root, &compile_info, &state) {
                    if let (Some(ref src_rel), Some(l), Some(c)) = (&anchor_src, line, col) {
                        if let Some(ref cached_anchor) = anchor_file_entry {
                            let target_file = root.join(src_rel);
                            let whole_file = rel_path.as_ref() == Some(src_rel);
                            let full_src = if whole_file { code.as_str() } else { cached_anchor.content.as_str() };
                            let abs_line0 = resolved_anchor_start_line
                                .unwrap_or(1)
                                .saturating_sub(1)
                                + l.saturating_sub(1);
                            let col0 = c.saturating_sub(1);
                            if let Ok(uri) = client.sync_document(&target_file, &language, full_src) {
                                if let Some(def) = client.definition(&uri, abs_line0, col0) {
                                    let def_path = PathBuf::from(&def.file_path);
                                    if let Some(def_cached) = get_or_load_file(&def_path) {
                                        let def_text = if whole_file && def_path == target_file {
                                            full_src
                                        } else {
                                            def_cached.content.as_str()
                                        };
                                        let rel = def_path
                                            .strip_prefix(&root)
                                            .unwrap_or(&def_path)
                                            .to_string_lossy()
                                            .replace('\\', "/");
                                        let def_lang = def_path
                                            .extension()
                                            .and_then(|e| e.to_str())
                                            .unwrap_or("c");
                                        let (resolved_name, resolved_kind, span_start, span_end) =
                                            enrich_definition_span(
                                                def_lang,
                                                def_text,
                                                &symbol_name,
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
                                            file_path: def.file_path,
                                            rel_path: rel,
                                            start_line: span_start,
                                            end_line: span_end,
                                            signature: sig,
                                            context_lines: build_context_lines(
                                                def_text, span_start, span_end, 500,
                                            ),
                                            source_engine: "clangd".to_string(),
                                        });
                                    }
                                }
                                lsp_hover =
                                    client.hover(&uri, abs_line0, col0).map(|h| h.contents);
                            }
                        }
                    }
                }
            }

            let defines = collect_project_defines_shared(
                &root,
                proj_root.as_deref(),
                &compile_info.defines,
                Some(&code),
            );
            let macro_eval = evaluate_macro(&symbol_name, &defines).or_else(|| {
                evaluate_enum_constant(
                    &root,
                    proj_root.as_deref(),
                    &symbol_name,
                    &defines,
                    Some(&code),
                )
            });
            // If clangd returned only a header forward-declaration prototype (`.h` function declaration
            // while background index is still warming), upgrade cleanly to the `.c` implementation body!
            let definition = match lsp_def {
                Some(ref d) if d.kind == "declaration" => {
                    let impl_def = find_symbol_in_project_at(
                        &root,
                        proj_root.as_deref(),
                        &symbol_name,
                        None,
                        &language,
                        None,
                        None,
                        None,
                        None,
                    )
                    .filter(|cand| cand.kind == "function");
                    impl_def.or(lsp_def)
                }
                other => other.or_else(|| {
                    find_symbol_in_project_at(
                        &root,
                        proj_root.as_deref(),
                        &symbol_name,
                        Some(&code),
                        &language,
                        line,
                        col,
                        anchor_src.as_deref(),
                        resolved_anchor_start_line,
                    )
                }),
            };

            let default_abi = cfg.hardware.as_ref().and_then(|h| h.default_abi.as_ref());
            let abi = AbiSpec {
                pointer_bits: abi_pointer_bits
                    .or_else(|| default_abi.map(|a| a.pointer_bits))
                    .unwrap_or(32),
                endian: abi_endian
                    .or_else(|| default_abi.map(|a| a.endian.clone()))
                    .unwrap_or_else(|| "little".to_string()),
                pack: abi_pack,
            };
            let peek = build_symbol_peek_info(
                &symbol_name,
                definition.as_ref(),
                macro_eval.as_ref(),
                lsp_hover.as_deref(),
                &abi,
                &defines,
                &root,
                proj_root.as_deref(),
                Some(&code),
            );

            Ok(SymbolLookupResult {
                definition,
                macro_eval,
                hover_text: lsp_hover,
                peek,
            })
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_workspace_symbols(app: AppHandle) -> Result<Vec<SymbolSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        let proj_root = resolve_project_root(&root, &cfg);
        Ok(with_validation_scope(|| {
            list_project_symbols(&root, proj_root.as_deref(), 200)
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}
