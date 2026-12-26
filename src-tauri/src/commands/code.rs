use crate::state::{
    authorized_external_doc_dir, current_config, current_root, ensure_compile_info_cached,
    ensure_shared_sysinc_cached, get_or_start_clangd, has_clangd, resolve_project_root, AppState,
};
use emde_code::cache::{
    get_or_load_file, invalidate_workspace, with_exclude_dirs, with_validation_scope,
};
use emde_code::clangd::{probe_clangd_status, ClangdStatus};
use emde_code::fold::{get_code_folds as ts_get_folds, FoldRange};
use emde_code::highlight::{
    analyze_code_syntax as ts_analyze_syntax,
    analyze_code_syntax_with_cached_anchor as ts_analyze_syntax_with_cached_anchor,
    highlight_code as ts_highlight,
    highlight_code_with_cached_anchor as ts_highlight_with_cached_anchor,
    CodeSyntaxResult, HighlightSpan,
};
use emde_code::layout::AbiSpec;
use emde_code::project::ProjectCompileInfo;
use emde_code::references::{
    find_references_in_scope, Reference, ReferenceOriginInput, ReferenceSearchOptions,
};
use emde_code::resolver::{
    analyze_semantics_with_anchor, inspect_source_anchor_in_scope, is_c_family_lang,
    resolve_symbol, AnalysisScope, ResolveSymbolInput, ResolveSymbolOutput, SemanticsOutput,
};
use emde_code::symbols::{
    is_asm_lang, is_linker_lang, list_project_symbols, resolve_code_anchor_path_in_scope,
    SymbolLocation, SymbolSummary,
};
use serde::Deserialize;
use std::collections::HashMap;
use tauri::{AppHandle, Manager};

pub type CodeSemanticsResult = SemanticsOutput;
pub type SymbolLookupResult = ResolveSymbolOutput;

fn resolve_anchor_target(
    app: &AppHandle,
    state: &AppState,
    src_rel: &str,
) -> Option<std::path::PathBuf> {
    if let Ok(root) = current_root(state) {
        let cfg = current_config(state);
        let proj_root = resolve_project_root(&root, &cfg);
        // Fast path: resolve workspace/projectRoot anchors directly without blocking on cold compile DB generation
        if let Some(found) = resolve_code_anchor_path_in_scope(
            Some(&root),
            proj_root.as_deref(),
            None,
            &[],
            src_rel,
        ) {
            return Some(found);
        }
        let compile_info = ensure_compile_info_cached(&root, &cfg, state);
        return resolve_code_anchor_path_in_scope(
            Some(&root),
            proj_root.as_deref(),
            None,
            &compile_info.system_include_dirs,
            src_rel,
        );
    }
    let shared_sysinc = ensure_shared_sysinc_cached(app, state);
    resolve_code_anchor_path_in_scope(None, None, None, &shared_sysinc, src_rel)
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
            if let Some(target) = resolve_anchor_target(&app, &state, src_rel) {
                if let Some(cached) = get_or_load_file(&target) {
                    return ts_highlight_with_cached_anchor(
                        &language,
                        &code,
                        Some(&cached),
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FenceHighlightRequest {
    language: String,
    code: String,
    byte_offset: usize,
    anchor_src: Option<String>,
    anchor_start_line: Option<usize>,
}

/// Batch-highlight all fenced code blocks inside a Markdown document in a single IPC roundtrip,
/// shifting every span into full-document UTF-8 byte coordinates so `.md` views share the exact
/// same Tree-sitter colors & AST navigation roles as standalone files and ProseMirror code blocks.
#[tauri::command]
pub async fn highlight_markdown_fences(
    app: AppHandle,
    fences: Vec<FenceHighlightRequest>,
) -> Vec<HighlightSpan> {
    tauri::async_runtime::spawn_blocking(move || {
        if fences.is_empty() {
            return Vec::new();
        }
        let state = app.state::<AppState>();
        let root_opt = current_root(&state).ok();
        let cfg_opt = root_opt.as_ref().map(|_| current_config(&state));
        let proj_opt = match (&root_opt, &cfg_opt) {
            (Some(r), Some(cfg)) => resolve_project_root(r, cfg),
            _ => None,
        };
        // Lazy sysinc fallback: never stall initial fence highlighting on cold compile DB generation
        // unless an anchor genuinely fails workspace/projectRoot lookup (e.g. points into toolchain sysinc).
        let mut lazy_sysinc: Option<Vec<String>> = None;

        let mut all = Vec::new();
        with_validation_scope(|| {
            for req in fences {
                let mut spans = if let (Some(ref src_rel), Some(ref root)) = (&req.anchor_src, &root_opt) {
                    let target = resolve_code_anchor_path_in_scope(
                        Some(root),
                        proj_opt.as_deref(),
                        None,
                        &[],
                        src_rel,
                    )
                    .or_else(|| {
                        let sys = lazy_sysinc.get_or_insert_with(|| {
                            cfg_opt
                                .as_ref()
                                .map(|cfg| {
                                    ensure_compile_info_cached(root, cfg, &state)
                                        .system_include_dirs
                                        .clone()
                                })
                                .unwrap_or_default()
                        });
                        if sys.is_empty() {
                            None
                        } else {
                            resolve_code_anchor_path_in_scope(
                                Some(root),
                                proj_opt.as_deref(),
                                None,
                                sys,
                                src_rel,
                            )
                        }
                    });
                    if let Some(target) = target {
                        if let Some(cached) = get_or_load_file(&target) {
                            ts_highlight_with_cached_anchor(
                                &req.language,
                                &req.code,
                                Some(&cached),
                                req.anchor_start_line,
                            )
                        } else {
                            ts_highlight(&req.language, &req.code)
                        }
                    } else {
                        ts_highlight(&req.language, &req.code)
                    }
                } else {
                    ts_highlight(&req.language, &req.code)
                };
                for s in &mut spans {
                    s.start_byte += req.byte_offset;
                    s.end_byte += req.byte_offset;
                }
                all.extend(spans);
            }
        });
        all.sort_by_key(|s| (s.start_byte, s.end_byte));
        all
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub async fn analyze_code_syntax(
    app: AppHandle,
    language: String,
    code: String,
    anchor_src: Option<String>,
    anchor_start_line: Option<usize>,
) -> CodeSyntaxResult {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(ref src_rel) = anchor_src {
            let state = app.state::<AppState>();
            if let Some(target) = resolve_anchor_target(&app, &state, src_rel) {
                if let Some(cached) = get_or_load_file(&target) {
                    return ts_analyze_syntax_with_cached_anchor(
                        &language,
                        &code,
                        Some(&cached),
                        anchor_start_line,
                    );
                }
            }
        }
        ts_analyze_syntax(&language, &code)
    })
    .await
    .unwrap_or(CodeSyntaxResult {
        spans: Vec::new(),
        folds: Vec::new(),
    })
}

#[tauri::command]
pub async fn get_code_folds(language: String, code: String) -> Vec<FoldRange> {
    tauri::async_runtime::spawn_blocking(move || ts_get_folds(&language, &code))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn ensure_code_project(
    app: AppHandle,
    force: Option<bool>,
) -> Result<ProjectCompileInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        if force.unwrap_or(false) {
            let proj_root = resolve_project_root(&root, &cfg);
            invalidate_workspace(&root);
            if let Some(ref proj) = proj_root {
                invalidate_workspace(proj);
            }
            if let Ok(mut g) = state.compile_info.lock() {
                *g = None;
            }
        }
        Ok((*ensure_compile_info_cached(&root, &cfg, &state)).clone())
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
#[allow(clippy::too_many_arguments)]
pub async fn analyze_code_semantics(
    app: AppHandle,
    code: String,
    peer_code: Option<String>,
    doc_path: Option<String>,
    language: String,
    rel_path: Option<String>,
    anchor_src: Option<String>,
    abi_pointer_bits: Option<u8>,
    abi_endian: Option<String>,
    abi_pack: Option<usize>,
    allow_clangd: Option<bool>,
) -> Result<CodeSemanticsResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let is_c_family = is_c_family_lang(&language);

        with_validation_scope(|| {
            if let Ok(root) = current_root(&state) {
                let cfg = current_config(&state);
                let proj_root = resolve_project_root(&root, &cfg);
                let compile_info = ensure_compile_info_cached(&root, &cfg, &state);
                let client = if allow_clangd.unwrap_or(false) && is_c_family {
                    get_or_start_clangd(&root, &compile_info, &state)
                } else {
                    None
                };
                let clangd_running = client.is_some() || has_clangd(&state);
                let default_abi = cfg.hardware.as_ref().and_then(|h| h.default_abi.as_ref());
                let abi = AbiSpec {
                    pointer_bits: abi_pointer_bits
                        .or_else(|| default_abi.map(|a| a.pointer_bits))
                        .unwrap_or(32),
                    endian: abi_endian
                        .or_else(|| default_abi.map(|a| a.endian.as_str().to_string()))
                        .unwrap_or_else(|| "little".to_string()),
                    pack: abi_pack,
                };
                let scope = AnalysisScope::Workspace {
                    workspace_root: &root,
                    project_root: proj_root.as_deref(),
                    compile_info: &compile_info,
                    clangd: client.as_deref(),
                };
                Ok(analyze_semantics_with_anchor(
                    scope,
                    &code,
                    peer_code.as_deref(),
                    &language,
                    rel_path.as_deref(),
                    anchor_src.as_deref(),
                    &abi,
                    clangd_running,
                ))
            } else {
                let doc_dir = authorized_external_doc_dir(&state, doc_path.as_deref());
                let shared_sysinc = ensure_shared_sysinc_cached(&app, &state);
                let abi = AbiSpec {
                    pointer_bits: abi_pointer_bits.unwrap_or(32),
                    endian: abi_endian.unwrap_or_else(|| "little".to_string()),
                    pack: abi_pack,
                };
                let scope = AnalysisScope::StandaloneDocument {
                    doc_dir: doc_dir.as_deref(),
                    system_include_dirs: &shared_sysinc,
                };
                Ok(analyze_semantics_with_anchor(
                    scope,
                    &code,
                    peer_code.as_deref(),
                    &language,
                    rel_path.as_deref(),
                    anchor_src.as_deref(),
                    &abi,
                    false,
                ))
            }
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn find_code_references(
    app: AppHandle,
    symbol: String,
    origin: Option<ReferenceOriginInput>,
    dirty_overrides: Option<HashMap<String, String>>,
    include_markdown: Option<bool>,
) -> Result<Vec<Reference>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state).ok();
        let cfg = current_config(&state);
        let project = root.as_deref().and_then(|r| resolve_project_root(r, &cfg));
        let overrides = dirty_overrides.unwrap_or_default();
        let want_md = include_markdown.unwrap_or(true);
        with_validation_scope(|| {
            let exclude_dirs = cfg
                .code
                .as_ref()
                .map(|c| c.exclude_dirs.as_slice())
                .unwrap_or(&[]);
            with_exclude_dirs(exclude_dirs, || {
                let client = match (root.as_deref(), origin.as_ref()) {
                    (Some(ws_root), Some(orig)) if !orig.path.is_empty() => {
                        let info = ensure_compile_info_cached(ws_root, &cfg, &state);
                        get_or_start_clangd(ws_root, &info, &state)
                    }
                    _ => None,
                };
                Ok(find_references_in_scope(ReferenceSearchOptions {
                    workspace_root: root.as_deref(),
                    project_root: project.as_deref(),
                    symbol: &symbol,
                    origin: origin.as_ref(),
                    clangd: client.as_deref(),
                    dirty_overrides: &overrides,
                    include_markdown: want_md,
                }))
            })
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn inspect_source_anchor(
    app: AppHandle,
    raw_comment: String,
    current_doc_path: Option<String>,
) -> Result<Option<SymbolLocation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let Ok(root) = current_root(&state) else {
            return Ok(None);
        };
        let cfg = current_config(&state);
        Ok(with_validation_scope(|| {
            inspect_source_anchor_in_scope(&root, &cfg, current_doc_path.as_deref(), &raw_comment)
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn lookup_code_symbol(
    app: AppHandle,
    symbol_name: String,
    code: String,
    peer_code: Option<String>,
    doc_path: Option<String>,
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
    include_context_lines: Option<bool>,
) -> Result<SymbolLookupResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let want_context_lines = include_context_lines.unwrap_or(true);
        with_validation_scope(|| {
            if let Ok(root) = current_root(&state) {
                let cfg = current_config(&state);
                let proj_root = resolve_project_root(&root, &cfg);
                let compile_info = ensure_compile_info_cached(&root, &cfg, &state);
                let use_clangd = allow_clangd.unwrap_or(false)
                    && is_c_family_lang(&language)
                    && !is_asm_lang(&language)
                    && !is_linker_lang(&language);
                let client = if use_clangd {
                    get_or_start_clangd(&root, &compile_info, &state)
                } else {
                    None
                };
                let default_abi = cfg.hardware.as_ref().and_then(|h| h.default_abi.as_ref());
                let abi = AbiSpec {
                    pointer_bits: abi_pointer_bits
                        .or_else(|| default_abi.map(|a| a.pointer_bits))
                        .unwrap_or(32),
                    endian: abi_endian
                        .or_else(|| default_abi.map(|a| a.endian.as_str().to_string()))
                        .unwrap_or_else(|| "little".to_string()),
                    pack: abi_pack,
                };
                let scope = AnalysisScope::Workspace {
                    workspace_root: &root,
                    project_root: proj_root.as_deref(),
                    compile_info: &compile_info,
                    clangd: client.as_deref(),
                };
                Ok(resolve_symbol(ResolveSymbolInput {
                    scope,
                    symbol_name: &symbol_name,
                    code: &code,
                    peer_code: peer_code.as_deref(),
                    language: &language,
                    rel_path: rel_path.as_deref(),
                    line,
                    col,
                    anchor_src: anchor_src.as_deref(),
                    anchor_start_line,
                    abi: &abi,
                    include_context_lines: want_context_lines,
                }))
            } else {
                let doc_dir = authorized_external_doc_dir(&state, doc_path.as_deref());
                let shared_sysinc = ensure_shared_sysinc_cached(&app, &state);
                let abi = AbiSpec {
                    pointer_bits: abi_pointer_bits.unwrap_or(32),
                    endian: abi_endian.unwrap_or_else(|| "little".to_string()),
                    pack: abi_pack,
                };
                let scope = AnalysisScope::StandaloneDocument {
                    doc_dir: doc_dir.as_deref(),
                    system_include_dirs: &shared_sysinc,
                };
                Ok(resolve_symbol(ResolveSymbolInput {
                    scope,
                    symbol_name: &symbol_name,
                    code: &code,
                    peer_code: peer_code.as_deref(),
                    language: &language,
                    rel_path: rel_path.as_deref(),
                    line,
                    col,
                    anchor_src: anchor_src.as_deref(),
                    anchor_start_line,
                    abi: &abi,
                    include_context_lines: want_context_lines,
                }))
            }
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
        let exclude_dirs = cfg
            .code
            .as_ref()
            .map(|c| c.exclude_dirs.as_slice())
            .unwrap_or(&[]);
        Ok(with_validation_scope(|| {
            with_exclude_dirs(exclude_dirs, || {
                list_project_symbols(&root, proj_root.as_deref(), 200)
            })
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}
