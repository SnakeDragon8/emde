use crate::state::{collect_allowed_roots, current_root, AppState};
use emde_core::fs::{normalize_slashes, relative_posix_path, resolve_within_roots};
use emde_hw::{engine_status, HwEngineStatus};
use serde::Serialize;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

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
