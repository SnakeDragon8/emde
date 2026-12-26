use crate::hw_service::{
    analyze_hex_block_with_opener, analyze_hex_diff_service, analyze_reg_block_rw,
    analyze_reg_diff_rw, ensure_svd_loaded_rw, export_interactive_html_rw,
    inspect_hex_selection_service, lookup_svd_register_rw, mount_svd_file_rw,
    set_active_svd_chip_rw, ExportHtmlRequest, HwScope,
};
use crate::state::{
    collect_allowed_roots, current_config, current_epoch, current_root, resolve_project_root,
    AppState,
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
use emde_hw::hex::convert::HexSelectionInspection;
use emde_hw::hex::diff::HexDiffResult;
use emde_hw::hex::{HexAnalysisOverrides, HexAnalysisResult};
use emde_hw::svd::reg::{RegBlockResult, RegDiffResult};
use emde_hw::svd::{SvdChipSummary, SvdLookupHit, SvdPeripheralSummary, SvdRegistry};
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
        let mut store = state.binary_buffers.lock().map_err(|e| e.to_string())?;
        inspect_hex_selection_service(
            bytes.as_deref(),
            binary_handle.as_deref(),
            offset,
            length,
            end,
            &mut store,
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
    let _ = app.emit(
        HW_INDEX_UPDATED_EVENT,
        HwIndexUpdatedEvent {
            epoch,
            svd_count,
            peripheral_count,
            eda_loaded: false,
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
        let svd_path = canonical_normalized(Path::new(path.trim()));
        if let Some(parent) = svd_path.parent() {
            if let Ok(mut dirs) = state.allowed_external_dirs.lock() {
                dirs.insert(canonical_normalized(parent));
            }
        }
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
