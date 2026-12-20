use crate::state::{
    current_config, current_root, ensure_compile_info_cached, get_or_start_clangd, has_clangd,
    resolve_project_root, AppState,
};
use emde_code::cache::{get_or_load_file, invalidate_workspace, with_validation_scope};
use emde_code::clangd::{probe_clangd_status, ClangdStatus};
use emde_code::fold::{get_code_folds as ts_get_folds, FoldRange};
use emde_code::highlight::{
    analyze_code_syntax as ts_analyze_syntax,
    analyze_code_syntax_with_anchor as ts_analyze_syntax_with_anchor,
    highlight_code as ts_highlight, highlight_code_with_anchor as ts_highlight_with_anchor,
    CodeSyntaxResult, HighlightSpan,
};
use emde_code::layout::{compute_struct_layouts, AbiSpec, StructLayout};
use emde_code::macros::{
    collect_project_defines_shared, file_predefines, parse_defines_from_source, InactiveRegion,
};
use emde_code::project::ProjectCompileInfo;
use emde_code::resolver::{
    is_c_family_lang, resolve_inactive_regions, resolve_symbol, ResolveSymbolInput,
    ResolveSymbolOutput,
};
use emde_code::symbols::{
    is_asm_lang, is_asm_path, is_linker_lang, is_linker_path, list_project_symbols,
    resolve_code_anchor_path, SymbolSummary,
};
use emde_core::fs::resolve_within_workspace;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSemanticsResult {
    inactive_regions: Vec<InactiveRegion>,
    struct_layouts: Vec<StructLayout>,
    engine_mode: String, // "clangd" | "static-fallback"
}

pub type SymbolLookupResult = ResolveSymbolOutput;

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
                let cfg = current_config(&state);
                let compile_info = ensure_compile_info_cached(&root, &cfg, &state);
                let target = resolve_code_anchor_path(
                    &root,
                    &compile_info.system_include_dirs,
                    src_rel,
                )
                .unwrap_or_else(|| root.join(src_rel));
                if let Some(cached) = get_or_load_file(&target) {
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
        let sysinc_dirs: Vec<String> = root_opt
            .as_ref()
            .map(|r| {
                let cfg = current_config(&state);
                ensure_compile_info_cached(r, &cfg, &state).system_include_dirs
            })
            .unwrap_or_default();

        let mut all = Vec::new();
        with_validation_scope(|| {
            for req in fences {
                let mut spans = if let (Some(ref src_rel), Some(ref root)) = (&req.anchor_src, &root_opt) {
                    let target = resolve_code_anchor_path(root, &sysinc_dirs, src_rel)
                        .unwrap_or_else(|| root.join(src_rel));
                    if let Some(cached) = get_or_load_file(&target) {
                        ts_highlight_with_anchor(
                            &req.language,
                            &req.code,
                            Some(cached.content.as_str()),
                            req.anchor_start_line,
                        )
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
            if let Ok(root) = current_root(&state) {
                let cfg = current_config(&state);
                let compile_info = ensure_compile_info_cached(&root, &cfg, &state);
                let target = resolve_code_anchor_path(
                    &root,
                    &compile_info.system_include_dirs,
                    src_rel,
                )
                .unwrap_or_else(|| root.join(src_rel));
                if let Some(cached) = get_or_load_file(&target) {
                    return ts_analyze_syntax_with_anchor(
                        &language,
                        &code,
                        Some(cached.content.as_str()),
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
pub fn get_hw_status() -> emde_hw::HwEngineStatus {
    emde_hw::engine_status()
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
        let is_c_family = is_c_family_lang(&lang_l);
        let file = rel_path.as_deref().and_then(|path| {
            resolve_code_anchor_path(&root, &compile_info.system_include_dirs, path)
                .or_else(|| resolve_within_workspace(&root, path).ok())
        });
        let client = if allow_clangd.unwrap_or(false) && is_c_family {
            get_or_start_clangd(&root, &compile_info, &state)
        } else {
            None
        };
        let clangd_running = client.is_some() || has_clangd(&state);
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
            let inactive_regions = resolve_inactive_regions(
                &root,
                proj_root.as_deref(),
                &compile_info,
                client.as_deref(),
                file.as_deref(),
                &lang_l,
                &code,
                &defines,
            );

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
            let origin_path = origin
                .as_ref()
                .and_then(|o| resolve_within_workspace(&root, &o.path).ok());
            let locations = origin
                .and_then(|origin| {
                    let path = resolve_within_workspace(&root, &origin.path).ok()?;
                    if is_asm_path(&path) || is_linker_path(&path) {
                        return None;
                    }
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
            Ok(emde_code::references::find_references_scoped(
                &root,
                project.as_deref().unwrap_or(&root),
                &symbol,
                &locations,
                origin_path.as_deref(),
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
                    .or_else(|| default_abi.map(|a| a.endian.clone()))
                    .unwrap_or_else(|| "little".to_string()),
                pack: abi_pack,
            };
            Ok(resolve_symbol(ResolveSymbolInput {
                workspace_root: &root,
                project_root: proj_root.as_deref(),
                compile_info: &compile_info,
                clangd: client.as_deref(),
                symbol_name: &symbol_name,
                code: &code,
                language: &language,
                rel_path: rel_path.as_deref(),
                line,
                col,
                anchor_src: anchor_src.as_deref(),
                anchor_start_line,
                abi: &abi,
            }))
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
