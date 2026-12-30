use crate::hw_service::{
    scan_hex_proofread_issues, scan_hw_contract_proofread_issues_rw,
    scan_memmap_and_calc_proofread_issues, scan_reg_proofread_issues_rw, HwScope,
};
use crate::state::{
    collect_allowed_roots, current_config, current_epoch, current_root, resolve_project_root,
    AppState,
};
use emde_code::cache::{get_or_load_file, with_validation_scope};
use emde_code::symbols::extract_symbol_source_from_file;
use emde_core::anchor::{check_document_anchors_with_hooks, AnchorCheckResult};
use emde_core::diff::{apply_selected_hunks, compute_hunk_diff, TextDiffResult};
use emde_core::highlights::{load_highlights, save_highlights, F8HighlightEntry};
use emde_core::history::{list_snapshots, read_snapshot, record_snapshot, HistoryEntry};
use emde_core::proofread::{scan_markdown_proofread_with_cached_anchors, ProofreadIssue};
use tauri::{AppHandle, Manager};

#[tauri::command]
pub async fn run_proofread_scan(
    app: AppHandle,
    current_doc_path: Option<String>,
    markdown: String,
) -> Result<Vec<ProofreadIssue>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        let proj = resolve_project_root(&root, &cfg);
        let allowed_roots = collect_allowed_roots(&state);
        with_validation_scope(|| {
            let mut issues = scan_markdown_proofread_with_cached_anchors(
                &root,
                &cfg,
                current_doc_path.as_deref(),
                &markdown,
                |p| get_or_load_file(p).map(|cf| std::sync::Arc::clone(&cf.content)),
                |p, lang, _src, sym| extract_symbol_source_from_file(p, lang, sym),
            )
            .map_err(|e| e.to_string())?;
            let scope = HwScope {
                ws_root: Some(&root),
                project_root: proj.as_deref(),
                config: &cfg,
                allowed_roots: &allowed_roots,
                doc_path: current_doc_path.as_deref(),
                peer_code: None,
            };
            issues.extend(scan_hex_proofread_issues(&scope, &markdown));
            issues.extend(scan_memmap_and_calc_proofread_issues(&markdown));
            let epoch = current_epoch(&state);
            issues.extend(scan_reg_proofread_issues_rw(
                &scope,
                &markdown,
                &state.svd_registry,
                &state.svd_load_lock,
                epoch,
            ));
            issues.extend(scan_hw_contract_proofread_issues_rw(
                &scope,
                &markdown,
                &state.eda_registry,
                &state.eda_load_lock,
                epoch,
            ));
            issues.sort_by_key(|i| i.line);
            Ok(issues)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn load_f8_highlights(
    app: AppHandle,
    doc_key: String,
) -> Result<Vec<F8HighlightEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        load_highlights(&root, &doc_key).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_f8_highlights(
    app: AppHandle,
    doc_key: String,
    entries: Vec<F8HighlightEntry>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        save_highlights(&root, &doc_key, entries).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn check_doc_anchors(
    app: AppHandle,
    current_doc_path: Option<String>,
    markdown: String,
) -> Result<Vec<AnchorCheckResult>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        let cfg = current_config(&state);
        Ok(with_validation_scope(|| {
            check_document_anchors_with_hooks(
                &root,
                &cfg,
                current_doc_path.as_deref(),
                &markdown,
                |p| get_or_load_file(p).map(|cf| std::sync::Arc::clone(&cf.content)),
                |p, lang, _src, sym| extract_symbol_source_from_file(p, lang, sym),
            )
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn compute_text_diff(
    old_text: String,
    new_text: String,
    context_lines: Option<usize>,
) -> Result<TextDiffResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        compute_hunk_diff(&old_text, &new_text, context_lines.unwrap_or(2))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn apply_text_hunks(
    base_text: String,
    incoming_text: String,
    accepted_hunk_ids: Vec<String>,
    context_lines: Option<usize>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        apply_selected_hunks(
            &base_text,
            &incoming_text,
            &accepted_hunk_ids,
            context_lines.unwrap_or(2),
        )
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn record_doc_snapshot(
    app: AppHandle,
    doc_key: String,
    content: String,
    reason: String,
) -> Result<Option<HistoryEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        record_snapshot(&root, &doc_key, &content, &reason).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_doc_snapshots(
    app: AppHandle,
    doc_key: String,
) -> Result<Vec<HistoryEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        list_snapshots(&root, &doc_key).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_doc_snapshot(
    app: AppHandle,
    doc_key: String,
    snapshot_id: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let root = current_root(&state)?;
        read_snapshot(&root, &doc_key, &snapshot_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
