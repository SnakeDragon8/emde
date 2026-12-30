use crate::hw_service::{
    analyze_hex_block_with_opener, analyze_hex_diff_service, analyze_reg_block_rw,
    analyze_reg_diff_rw, ensure_eda_loaded_rw, ensure_svd_loaded_rw, export_interactive_html_rw,
    get_eda_project_overview_rw, inspect_hex_selection_resolved, lookup_eda_component_rw,
    lookup_eda_net_rw, lookup_svd_register_rw, mount_svd_file_rw, save_eda_fallback_png_service,
    search_eda_symbols_rw, search_svd_registers_rw, set_active_svd_chip_rw, ExportHtmlRequest,
    HwScope,
};
use crate::state::{
    collect_allowed_roots, current_config, current_epoch, current_root, is_external_path_authorized,
    resolve_project_root, AppState,
};
use emde_core::agent_rules::{generate_agent_rules_file, AgentRuleTarget, AgentRuleWriteResult};
use emde_core::annotation::{
    create_annotation_for_image as core_create_annotation,
    load_annotation_sidecar as core_load_annotation,
    save_annotation_sidecar as core_save_annotation, AnnotationDocument, CreatedAnnotationSidecar,
    LoadedAnnotationSidecar,
};
use emde_core::export_html::ExportHtmlResult;
use emde_core::fs::{canonical_normalized, normalize_slashes, relative_posix_path, resolve_within_roots};
use emde_core::workspace::{merge_frontmatter_overrides, Endianness};
use emde_hw::calc::{
    analyze_calc_block as hw_analyze_calc_block, CalcBlockResult, CalcOverrideValue,
};
use emde_hw::eda::{
    EdaComponentHit, EdaNetHit, EdaProjectOverview, EdaProjectSummary, EdaSearchHit,
};
use emde_hw::hex::convert::HexSelectionInspection;
use emde_hw::hex::diff::HexDiffResult;
use emde_hw::hex::{HexAnalysisOverrides, HexAnalysisResult};
use emde_hw::memmap::{analyze_memmap_block as hw_analyze_memmap_block, MemMapResult};
use emde_hw::svd::reg::{RegBlockResult, RegDiffResult};
use emde_hw::svd::{
    SvdChipSummary, SvdLookupHit, SvdPeripheralSummary, SvdRegisterSearchHit, SvdRegistry,
};
use emde_hw::{engine_status, HwEngineStatus, HwIndexUpdatedEvent, HW_INDEX_UPDATED_EVENT};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};

const MAX_BINARY_SLICE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB safety ceiling per IPC slice

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinarySourceInfo {
    pub handle: String,
    pub size: u64,
    pub rel_path: String,
}

#[tauri::command]
pub fn get_hw_status(app: AppHandle) -> HwEngineStatus {
    let state = app.state::<AppState>();
    let mut status = state
        .hw_status
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_else(engine_status);
    if let Ok(svd) = state.svd_index.lock() {
        if !svd.loaded_paths.is_empty() {
            status.svd_loaded = true;
            status.svd_count = svd.loaded_paths.len();
        }
    }
    if let Ok(eda) = state.eda_registry.read() {
        status.eda_loaded = !eda.is_empty();
    }
    status
}

/// Open a workspace or authorized external binary file (`.bin` / `.hex` / `.svd` / `.vcd` / `.pdf`)
/// and return a bounded opaque handle for zero-JSON-bloat paginated raw-byte slicing.
#[tauri::command]
pub async fn open_binary_source(app: AppHandle, path: String) -> Result<BinarySourceInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Err("文件路径为空".to_string());
        }
        let state = app.state::<AppState>();
        let allowed_roots = collect_allowed_roots(&state);
        if allowed_roots.is_empty() {
            return Err("当前没有已授权的工作区或目录".to_string());
        }
        let input = Path::new(trimmed);
        let candidate = if input.is_absolute() {
            input.to_path_buf()
        } else if let Ok(ws_root) = current_root(&state) {
            ws_root.join(input)
        } else {
            return Err("相对路径需要已打开的工作区".to_string());
        };

        let root_refs: Vec<&Path> = allowed_roots.iter().map(PathBuf::as_path).collect();
        let resolved = resolve_within_roots(&root_refs, &candidate)
            .ok_or_else(|| format!("拒绝访问授权范围外的路径：{trimmed}"))?;
        if !resolved.is_file() {
            return Err(format!("文件不存在：{trimmed}"));
        }
        let meta = std::fs::metadata(&resolved).map_err(|e| format!("读取文件属性失败：{e}"))?;
        let size = meta.len();
        let rel_path = match current_root(&state) {
            Ok(ws) => relative_posix_path(&ws, &resolved),
            Err(_) => normalize_slashes(&resolved),
        };

        let handle = state
            .binary_buffers
            .lock()
            .map_err(|e| e.to_string())?
            .open(resolved, size);
        Ok(BinarySourceInfo {
            handle,
            size,
            rel_path,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read an exact byte slice from an opened binary source using Tauri v2 Raw Response (`Vec<u8>`)
/// so multi-megabyte Hex / VCD / binary views stream smoothly without JSON serialization overhead.
#[tauri::command]
pub async fn read_binary_slice(
    app: AppHandle,
    handle: String,
    offset: u64,
    length: usize,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (path, size) = state
            .binary_buffers
            .lock()
            .map_err(|e| e.to_string())?
            .get(&handle)
            .ok_or_else(|| format!("无效或已关闭的二进制句柄：{handle}"))?;

        if offset >= size || length == 0 {
            return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
        }
        let capped = length.min(MAX_BINARY_SLICE_BYTES).min((size - offset) as usize);
        let mut file = File::open(&path).map_err(|e| format!("打开文件失败：{e}"))?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("定位偏移失败：{e}"))?;
        let mut buf = Vec::with_capacity(capped);
        file.take(capped as u64)
            .read_to_end(&mut buf)
            .map_err(|e| format!("读取字节切片失败：{e}"))?;
        Ok(tauri::ipc::Response::new(buf))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn close_binary_source(app: AppHandle, handle: String) -> Result<bool, String> {
    let state = app.state::<AppState>();
    let mut store = state.binary_buffers.lock().map_err(|e| e.to_string())?;
    Ok(store.close(&handle))
}

#[tauri::command]
pub async fn analyze_hex_block(
    app: AppHandle,
    code: String,
    doc_path: Option<String>,
    peer_code: Option<String>,
    overrides: Option<HexAnalysisOverrides>,
) -> Result<HexAnalysisResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: doc_path.as_deref(),
            peer_code: peer_code.as_deref(),
        };
        analyze_hex_block_with_opener(&scope, &code, overrides.as_ref(), |path, full_size| {
            let mut store = state.binary_buffers.lock().map_err(|e| e.to_string())?;
            Ok(store.open(path, full_size))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn analyze_hex_diff(
    app: AppHandle,
    code: String,
    doc_path: Option<String>,
) -> Result<HexDiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: doc_path.as_deref(),
            peer_code: None,
        };
        analyze_hex_diff_service(&scope, &code)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn inspect_hex_selection(
    app: AppHandle,
    bytes: Option<Vec<u8>>,
    binary_handle: Option<String>,
    offset: u64,
    length: usize,
    endian: Option<String>,
) -> Result<HexSelectionInspection, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let end = endian
            .as_deref()
            .map(Endianness::from_lossy)
            .unwrap_or(Endianness::Little);
        let resolved = if bytes.as_deref().is_some_and(|b| !b.is_empty()) {
            None
        } else {
            let handle = binary_handle
                .as_deref()
                .ok_or_else(|| "缺少字节数据或二进制句柄".to_string())?;
            let entry = {
                let mut store = state.binary_buffers.lock().map_err(|e| e.to_string())?;
                store
                    .get(handle)
                    .ok_or_else(|| format!("无效或已关闭的二进制句柄：{handle}"))?
            };
            Some(entry)
        };
        inspect_hex_selection_resolved(
            bytes.as_deref(),
            resolved.as_ref().map(|(p, sz)| (p.as_path(), *sz)),
            offset,
            length,
            end,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ==================== Phase 3.2: SVD & Register Commands ==================== */

fn sync_svd_state_and_emit(app: &AppHandle, state: &AppState, reg: &SvdRegistry, epoch: u64) {
    if current_epoch(state) != epoch {
        return;
    }
    let loaded_paths = reg.loaded_paths();
    let svd_count = loaded_paths.len();
    let peripheral_count = reg.peripheral_count();
    if let Ok(mut idx) = state.svd_index.lock() {
        idx.epoch = epoch;
        idx.loaded_paths = loaded_paths;
        idx.peripheral_count = peripheral_count;
    }
    let eda_loaded = state
        .eda_registry
        .read()
        .map(|r| !r.is_empty())
        .unwrap_or(false);
    let _ = app.emit(
        HW_INDEX_UPDATED_EVENT,
        HwIndexUpdatedEvent {
            epoch,
            svd_count,
            peripheral_count,
            eda_loaded,
        },
    );
}

#[tauri::command]
pub async fn ensure_svd_index(
    app: AppHandle,
    frontmatter_yaml: Option<String>,
    extra_paths: Option<Vec<String>>,
) -> Result<Vec<SvdChipSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let base_cfg = current_config(&state);
        let cfg = match frontmatter_yaml.as_deref() {
            Some(fm) if !fm.trim().is_empty() => merge_frontmatter_overrides(&base_cfg, fm),
            _ => base_cfg,
        };
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        let hints = extra_paths.unwrap_or_default();
        let (summaries, loaded_new) = ensure_svd_loaded_rw(
            &scope,
            &hints,
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )?;
        if loaded_new {
            if let Ok(reg) = state.svd_registry.read() {
                sync_svd_state_and_emit(&app, &state, &reg, epoch);
            }
        }
        Ok(summaries)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mount_svd_file(app: AppHandle, path: String) -> Result<Vec<SvdChipSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let raw_path = Path::new(path.trim());
        if !is_external_path_authorized(&state, raw_path) {
            return Err("拒绝挂载未授权的 SVD 文件，请通过文件选择框选择".to_string());
        }
        if !raw_path.is_file() {
            return Err(format!("SVD 文件不存在：{path}"));
        }
        let ext_ok = raw_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("svd") || e.eq_ignore_ascii_case("xml"));
        if !ext_ok {
            return Err("仅支持挂载 .svd 或 .xml 格式的 CMSIS-SVD 定义文件".to_string());
        }
        let svd_path = canonical_normalized(raw_path);
        let summaries = mount_svd_file_rw(
            &svd_path,
            ws_root.as_deref(),
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )?;
        if let Ok(reg) = state.svd_registry.read() {
            sync_svd_state_and_emit(&app, &state, &reg, epoch);
        }
        Ok(summaries)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_active_svd_chip(
    app: AppHandle,
    chip_id: String,
) -> Result<Vec<SvdChipSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let (summaries, loaded_new) = set_active_svd_chip_rw(
            &chip_id,
            ws_root.as_deref(),
            &state.svd_registry,
            &state.svd_load_lock,
        )?;
        if loaded_new {
            if let Ok(reg) = state.svd_registry.read() {
                sync_svd_state_and_emit(&app, &state, &reg, epoch);
            }
        }
        Ok(summaries)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_svd_chips(app: AppHandle) -> Result<Vec<SvdChipSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let reg = state.svd_registry.read().map_err(|e| e.to_string())?;
        Ok(reg.summaries())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_svd_peripherals(
    app: AppHandle,
    chip_hint: Option<String>,
) -> Result<Vec<SvdPeripheralSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let reg = state.svd_registry.read().map_err(|e| e.to_string())?;
        Ok(reg.list_peripherals(chip_hint.as_deref()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lookup_svd_register(
    app: AppHandle,
    query: String,
    chip_hint: Option<String>,
) -> Result<Option<SvdLookupHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        let (hit, loaded_new) = lookup_svd_register_rw(
            &scope,
            &query,
            chip_hint.as_deref(),
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )?;
        if loaded_new {
            if let Ok(reg) = state.svd_registry.read() {
                sync_svd_state_and_emit(&app, &state, &reg, epoch);
            }
        }
        Ok(hit)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn analyze_reg_block(
    app: AppHandle,
    code: String,
    frontmatter_yaml: Option<String>,
) -> Result<RegBlockResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let base_cfg = current_config(&state);
        let cfg = match frontmatter_yaml.as_deref() {
            Some(fm) if !fm.trim().is_empty() => merge_frontmatter_overrides(&base_cfg, fm),
            _ => base_cfg,
        };
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        let (res, loaded_new) = analyze_reg_block_rw(
            &scope,
            &code,
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )?;
        if loaded_new {
            if let Ok(reg) = state.svd_registry.read() {
                sync_svd_state_and_emit(&app, &state, &reg, epoch);
            }
        }
        Ok(res)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn analyze_reg_diff(
    app: AppHandle,
    code: String,
    frontmatter_yaml: Option<String>,
) -> Result<RegDiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let base_cfg = current_config(&state);
        let cfg = match frontmatter_yaml.as_deref() {
            Some(fm) if !fm.trim().is_empty() => merge_frontmatter_overrides(&base_cfg, fm),
            _ => base_cfg,
        };
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        let (res, loaded_new) = analyze_reg_diff_rw(
            &scope,
            &code,
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )?;
        if loaded_new {
            if let Ok(reg) = state.svd_registry.read() {
                sync_svd_state_and_emit(&app, &state, &reg, epoch);
            }
        }
        Ok(res)
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ==================== Phase 3.3: Layered Annotation & Agent Rules ==================== */

#[tauri::command]
pub async fn load_annotation_sidecar(
    app: AppHandle,
    current_doc_path: Option<String>,
    img_src: String,
    ann_param: String,
) -> Result<LoadedAnnotationSidecar, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_load_annotation(&root, current_doc_path.as_deref(), &img_src, &ann_param)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_annotation_for_image(
    app: AppHandle,
    current_doc_path: Option<String>,
    raw_image_src: String,
    alt_text: String,
) -> Result<CreatedAnnotationSidecar, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_create_annotation(&root, current_doc_path.as_deref(), &raw_image_src, &alt_text)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_annotation_sidecar(
    app: AppHandle,
    current_doc_path: Option<String>,
    img_src: String,
    ann_param: String,
    doc: AnnotationDocument,
    png_base64: Option<String>,
) -> Result<LoadedAnnotationSidecar, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        core_save_annotation(
            &root,
            current_doc_path.as_deref(),
            &img_src,
            &ann_param,
            doc,
            png_base64.as_deref(),
        )
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn generate_agent_rules(
    app: AppHandle,
    target: AgentRuleTarget,
) -> Result<AgentRuleWriteResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        generate_agent_rules_file(&root, target).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ==================== Phase 3.4: Self-Contained Interactive HTML Export ==================== */

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_interactive_html(
    app: AppHandle,
    markdown: String,
    title: String,
    theme: String,
    doc_path: Option<String>,
    output_path: String,
    mermaid_svgs: Option<BTreeMap<String, String>>,
) -> Result<ExportHtmlResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed_out = output_path.trim();
        if trimmed_out.is_empty() {
            return Err("导出文件路径为空".to_string());
        }
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: doc_path.as_deref(),
            peer_code: None,
        };
        export_interactive_html_rw(
            &scope,
            ExportHtmlRequest {
                markdown: &markdown,
                title: &title,
                theme: &theme,
                mermaid_svgs: mermaid_svgs.unwrap_or_default(),
                output_path: Path::new(trimmed_out),
            },
            &state.binary_buffers,
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ==================== Phase 4.1: MemMap & Engineering Calc ==================== */

#[tauri::command]
pub async fn analyze_memmap_block(code: String) -> Result<MemMapResult, String> {
    tauri::async_runtime::spawn_blocking(move || hw_analyze_memmap_block(&code))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn analyze_calc_block(
    code: String,
    overrides: Option<BTreeMap<String, CalcOverrideValue>>,
) -> Result<CalcBlockResult, String> {
    tauri::async_runtime::spawn_blocking(move || hw_analyze_calc_block(&code, overrides.as_ref()))
        .await
        .map_err(|e| e.to_string())
}

/* ==================== Phase 4.3 & 4.4: EasyEDA Netlist & Cross-Search ==================== */

#[tauri::command]
pub async fn ensure_eda_index(app: AppHandle) -> Result<Vec<EdaProjectSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        let (summaries, _) =
            ensure_eda_loaded_rw(&scope, &state.eda_registry, &state.eda_load_lock, epoch)?;
        Ok(summaries)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_eda_project_overview(
    app: AppHandle,
    project_hint: Option<String>,
) -> Result<Option<EdaProjectOverview>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        get_eda_project_overview_rw(
            &scope,
            project_hint.as_deref(),
            &state.eda_registry,
            &state.eda_load_lock,
            epoch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_eda_projects(app: AppHandle) -> Result<Vec<EdaProjectSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let reg = state.eda_registry.read().map_err(|e| e.to_string())?;
        Ok(reg.summaries())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lookup_eda_component(
    app: AppHandle,
    designator: String,
    project_hint: Option<String>,
) -> Result<Option<EdaComponentHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        lookup_eda_component_rw(
            &scope,
            &designator,
            project_hint.as_deref(),
            &state.eda_registry,
            &state.eda_load_lock,
            epoch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn lookup_eda_net(
    app: AppHandle,
    net_name: String,
    project_hint: Option<String>,
) -> Result<Option<EdaNetHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        lookup_eda_net_rw(
            &scope,
            &net_name,
            project_hint.as_deref(),
            &state.eda_registry,
            &state.eda_load_lock,
            epoch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_eda_symbols(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<EdaSearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        search_eda_symbols_rw(
            &scope,
            &query,
            limit.unwrap_or(30),
            &state.eda_registry,
            &state.eda_load_lock,
            epoch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_svd_registers(
    app: AppHandle,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SvdRegisterSearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let epoch = current_epoch(&state);
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: None,
            peer_code: None,
        };
        search_svd_registers_rw(
            &scope,
            &query,
            limit.unwrap_or(30),
            &state.svd_registry,
            &state.svd_load_lock,
            epoch,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_eda_fallback_png(
    app: AppHandle,
    doc_path: Option<String>,
    target_path: String,
    png_base64: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let ws_root = current_root(&state).ok();
        let cfg = current_config(&state);
        let proj_root = ws_root
            .as_deref()
            .and_then(|ws| resolve_project_root(ws, &cfg));
        let allowed_roots = collect_allowed_roots(&state);
        let scope = HwScope {
            ws_root: ws_root.as_deref(),
            project_root: proj_root.as_deref(),
            config: &cfg,
            allowed_roots: &allowed_roots,
            doc_path: doc_path.as_deref(),
            peer_code: None,
        };
        save_eda_fallback_png_service(&scope, &target_path, &png_base64)
    })
    .await
    .map_err(|e| e.to_string())?
}
