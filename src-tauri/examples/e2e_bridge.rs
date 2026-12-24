//! Real-Rust stdio JSON-Lines IPC bridge strictly for Playwright E2E testing.
//!
//! Built as a Cargo example (`cargo build -p emde-app --example e2e_bridge`), so it is NEVER
//! compiled into or shipped with the production `EMDE.exe` binary, yet lets Playwright E2E
//! exercise the real `emde-core` and `emde-code` Rust engines on real temporary disk workspaces.

use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

use emde_code::cache::{get_or_load_file, invalidate_workspace, with_validation_scope};
use emde_code::clangd::ClangdStatus;
use emde_code::fold::get_code_folds;
use emde_code::highlight::{
    analyze_code_syntax, analyze_code_syntax_with_anchor, highlight_code,
    highlight_code_with_anchor, HighlightSpan,
};
use emde_code::layout::AbiSpec;
use emde_code::project::{ensure_compile_database, ensure_shared_sysinc_dir, ProjectCompileInfo};
use emde_code::references::{
    find_references_in_scope, ReferenceOriginInput, ReferenceSearchOptions,
};
use emde_code::resolver::{
    analyze_semantics, inspect_source_anchor_in_scope, resolve_symbol, AnalysisScope,
    ResolveSymbolInput,
};
use emde_code::symbols::{
    extract_symbol_source, list_project_symbols, resolve_code_anchor_path_in_scope,
};
use emde_core::anchor::check_document_anchors;
use emde_core::diagram::{extract_html_diagram, read_diagram_source};
use emde_core::diff::{apply_selected_hunks, compute_hunk_diff};
use emde_core::fs::{
    create_workspace_dir, delete_workspace_entry, list_workspace_tree, read_text_file,
    rename_workspace_entry, resolve_within_workspace, save_pasted_asset, stat_workspace_file,
    write_text_file, TreeNode,
};
use emde_core::highlights::{load_highlights, save_highlights, F8HighlightEntry};
use emde_core::history::{list_snapshots, read_snapshot, record_snapshot};
use emde_core::proofread::scan_markdown_proofread_with_anchors;
use emde_core::workspace::{
    discover_workspace, init_workspace_config, normalize_slashes, WorkspaceConfig,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
struct RpcRequest {
    #[serde(default)]
    session: String,
    cmd: String,
    #[serde(default)]
    args: Value,
}

#[derive(Default)]
struct BridgeState {
    ws_root: Option<PathBuf>,
    ws_config: WorkspaceConfig,
    compile_info: Option<ProjectCompileInfo>,
    shared_sysinc: Option<Vec<String>>,
}

impl BridgeState {
    fn root(&self) -> Result<PathBuf, String> {
        self.ws_root
            .clone()
            .ok_or_else(|| "尚未打开工作区目录".to_string())
    }

    fn project_root(&self, ws: &Path) -> Option<PathBuf> {
        self.ws_config
            .project_root
            .as_deref()
            .map(|p| ws.join(p))
            .filter(|p| p.is_dir())
    }

    fn compile_info(&mut self, ws: &Path) -> ProjectCompileInfo {
        if let Some(ref info) = self.compile_info {
            return info.clone();
        }
        let proj = self.project_root(ws);
        let code_cfg = self.ws_config.code.as_ref();
        let info = ensure_compile_database(
            ws,
            proj.as_deref(),
            code_cfg.and_then(|c| c.compile_commands.as_deref()),
            code_cfg.and_then(|c| c.ide_project.as_deref()),
            code_cfg.map(|c| c.extra_args.as_slice()).unwrap_or(&[]),
        );
        self.compile_info = Some(info.clone());
        info
    }

    fn shared_sysinc(&mut self) -> Vec<String> {
        if let Some(ref dirs) = self.shared_sysinc {
            return dirs.clone();
        }
        let dir = std::env::temp_dir().join("emde-e2e-sysinc");
        let dirs: Vec<String> = ensure_shared_sysinc_dir(&dir)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .into_iter()
            .collect();
        self.shared_sysinc = Some(dirs.clone());
        dirs
    }

    fn activate(&mut self, path: &str) -> Result<(emde_core::workspace::WorkspaceDiscovery, PathBuf), String> {
        let input = PathBuf::from(path);
        if !input.is_dir() {
            return Err(format!("目录不存在：{path}"));
        }
        if let Some(ref prev) = self.ws_root {
            invalidate_workspace(prev);
        }
        let discovery = discover_workspace(&input).map_err(|e| e.to_string())?;
        let ws_root = PathBuf::from(&discovery.workspace_root);
        invalidate_workspace(&ws_root);
        self.ws_root = Some(ws_root.clone());
        self.ws_config = discovery.config.clone();
        self.compile_info = None;
        Ok((discovery, ws_root))
    }
}

fn str_arg(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("missing string arg `{key}`"))
}

fn opt_str_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn opt_usize_arg(args: &Value, key: &str) -> Option<usize> {
    args.get(key).and_then(|v| v.as_u64()).map(|n| n as usize)
}

fn collect_tree_files(nodes: &[TreeNode], out: &mut Vec<String>) {
    for node in nodes {
        if node.is_dir {
            collect_tree_files(&node.children, out);
        } else {
            out.push(node.rel_path.clone());
        }
    }
}

fn is_md(rel: &str) -> bool {
    let l = rel.to_ascii_lowercase();
    l.ends_with(".md") || l.ends_with(".markdown")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FenceReq {
    language: String,
    code: String,
    byte_offset: usize,
    anchor_src: Option<String>,
    anchor_start_line: Option<usize>,
}

fn handle(state: &mut BridgeState, cmd: &str, args: &Value) -> Result<Value, String> {
    match cmd {
        "__set_workspace" => {
            let path = str_arg(args, "path")?;
            let (disc, _) = state.activate(&path)?;
            Ok(serde_json::to_value(disc).unwrap())
        }
        "__write_raw" => {
            let root = state.root()?;
            let rel = str_arg(args, "path")?;
            let content = str_arg(args, "content")?;
            write_text_file(&root, &rel, &content).map_err(|e| e.to_string())?;
            invalidate_workspace(&root);
            if let Some(proj) = state.project_root(&root) {
                invalidate_workspace(&proj);
            }
            let config_changed = rel.ends_with("workspace.json") || rel.ends_with("compile_commands.json");
            if config_changed {
                if let Ok(disc) = discover_workspace(&root) {
                    state.ws_config = disc.config;
                    state.compile_info = None;
                }
            }
            let (doc_paths, source_paths) = if is_md(&rel) {
                (vec![rel], Vec::new())
            } else {
                (Vec::new(), vec![rel])
            };
            Ok(json!({
                "docPaths": doc_paths,
                "sourcePaths": source_paths,
                "configChanged": config_changed
            }))
        }
        "__read_raw" => {
            let root = state.root()?;
            let rel = str_arg(args, "path")?;
            let content = read_text_file(&root, &rel).map_err(|e| e.to_string())?;
            Ok(Value::String(content))
        }
        "open_workspace" => {
            let path = str_arg(args, "path")?;
            let (disc, _) = state.activate(&path)?;
            Ok(serde_json::to_value(disc).unwrap())
        }
        "open_workspace_bundle" => {
            let path = str_arg(args, "path")?;
            let tab_paths: Vec<String> = args
                .get("tabPaths")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let fallback_if_empty = args
                .get("fallbackIfEmpty")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let (discovery, ws_root) = state.activate(&path)?;
            let tree = list_workspace_tree(&ws_root, 8).map_err(|e| e.to_string())?;
            let mut all_files = Vec::new();
            collect_tree_files(&tree, &mut all_files);
            let valid: HashSet<&str> = all_files.iter().map(|s| s.as_str()).collect();
            let mut files = HashMap::new();
            for rel in &tab_paths {
                if valid.contains(rel.as_str()) && !files.contains_key(rel) {
                    if let Ok(content) = read_text_file(&ws_root, rel) {
                        files.insert(rel.clone(), content);
                    }
                }
            }
            if files.is_empty() && fallback_if_empty {
                let mut mds: Vec<&String> = all_files.iter().filter(|r| is_md(r)).collect();
                if let Some(pos) = mds.iter().position(|r| r.eq_ignore_ascii_case("readme.md")) {
                    if pos > 0 {
                        let rm = mds.remove(pos);
                        mds.insert(0, rm);
                    }
                }
                for rel in mds {
                    if let Ok(content) = read_text_file(&ws_root, rel) {
                        files.insert(rel.clone(), content);
                        break;
                    }
                }
            }
            Ok(json!({ "status": "loaded", "discovery": discovery, "tree": tree, "files": files }))
        }
        "init_workspace_dir" => {
            let root = state.root()?;
            let disc = init_workspace_config(&root).map_err(|e| e.to_string())?;
            state.ws_config = disc.config.clone();
            state.compile_info = None;
            Ok(serde_json::to_value(disc).unwrap())
        }
        "list_workspace_tree" => {
            let root = state.root()?;
            let tree = list_workspace_tree(&root, 8).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(tree).unwrap())
        }
        "read_markdown_file" => {
            let root = state.root()?;
            let rel = str_arg(args, "path")?;
            let content = read_text_file(&root, &rel).map_err(|e| e.to_string())?;
            Ok(Value::String(content))
        }
        "write_markdown_file" => {
            let root = state.root()?;
            let rel = str_arg(args, "path")?;
            let content = str_arg(args, "content")?;
            if let Ok(prev) = read_text_file(&root, &rel) {
                if prev != content {
                    let _ = record_snapshot(&root, &rel, &prev, "save");
                }
            }
            write_text_file(&root, &rel, &content).map_err(|e| e.to_string())?;
            let _ = record_snapshot(&root, &rel, &content, "save");
            invalidate_workspace(&root);
            Ok(Value::Null)
        }
        "create_markdown_file" => {
            let root = state.root()?;
            let rel = str_arg(args, "relPath")?;
            let initial = str_arg(args, "initialContent")?;
            let full = resolve_within_workspace(&root, &rel).map_err(|e| e.to_string())?;
            if full.exists() {
                return Err(format!("文件已存在：{rel}"));
            }
            write_text_file(&root, &rel, &initial).map_err(|e| e.to_string())?;
            invalidate_workspace(&root);
            Ok(Value::String(normalize_slashes(&full)))
        }
        "create_workspace_dir" => {
            let root = state.root()?;
            let rel = str_arg(args, "relPath")?;
            create_workspace_dir(&root, &rel).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "rename_workspace_entry" => {
            let root = state.root()?;
            let old_rel = str_arg(args, "oldRelPath")?;
            let new_rel = str_arg(args, "newRelPath")?;
            rename_workspace_entry(&root, &old_rel, &new_rel).map_err(|e| e.to_string())?;
            invalidate_workspace(&root);
            Ok(Value::Null)
        }
        "delete_workspace_entry" => {
            let root = state.root()?;
            let rel = str_arg(args, "relPath")?;
            delete_workspace_entry(&root, &rel).map_err(|e| e.to_string())?;
            invalidate_workspace(&root);
            Ok(Value::Null)
        }
        "stat_workspace_file" => {
            let root = state.root()?;
            let rel = str_arg(args, "path")?;
            let st = stat_workspace_file(&root, &rel).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(st).unwrap())
        }
        "save_pasted_asset" => {
            let root = state.root()?;
            let cur = opt_str_arg(args, "currentDocPath");
            let ext = str_arg(args, "ext")?;
            let b64 = str_arg(args, "base64Data")?;
            let saved = save_pasted_asset(&root, cur.as_deref(), &ext, &b64).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(saved).unwrap())
        }
        "extract_html_diagram" => {
            let root = state.root()?;
            let cur = opt_str_arg(args, "currentDocPath");
            let title = str_arg(args, "title")?;
            let html = str_arg(args, "htmlContent")?;
            let png = opt_str_arg(args, "pngBase64");
            let extracted = extract_html_diagram(&root, cur.as_deref(), &title, &html, png.as_deref())
                .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(extracted).unwrap())
        }
        "read_diagram_source" => {
            let root = state.root()?;
            let cur = opt_str_arg(args, "currentDocPath");
            let png = str_arg(args, "pngSrc")?;
            let param = str_arg(args, "emdeParam")?;
            let src = read_diagram_source(&root, cur.as_deref(), &png, &param).map_err(|e| e.to_string())?;
            Ok(Value::String(src))
        }
        "highlight_code" => {
            let lang = str_arg(args, "language")?;
            let code = str_arg(args, "code")?;
            let anchor_src = opt_str_arg(args, "anchorSrc");
            let anchor_start = opt_usize_arg(args, "anchorStartLine");
            let spans = if let Some(ref src_rel) = anchor_src {
                let target = resolve_anchor_file(state, src_rel);
                if let Some(cf) = target.and_then(|p| get_or_load_file(&p)) {
                    highlight_code_with_anchor(&lang, &code, Some(cf.content.as_str()), anchor_start)
                } else {
                    highlight_code(&lang, &code)
                }
            } else {
                highlight_code(&lang, &code)
            };
            Ok(serde_json::to_value(spans).unwrap())
        }
        "analyze_code_syntax" => {
            let lang = str_arg(args, "language")?;
            let code = str_arg(args, "code")?;
            let anchor_src = opt_str_arg(args, "anchorSrc");
            let anchor_start = opt_usize_arg(args, "anchorStartLine");
            let res = if let Some(ref src_rel) = anchor_src {
                let target = resolve_anchor_file(state, src_rel);
                if let Some(cf) = target.and_then(|p| get_or_load_file(&p)) {
                    analyze_code_syntax_with_anchor(&lang, &code, Some(cf.content.as_str()), anchor_start)
                } else {
                    analyze_code_syntax(&lang, &code)
                }
            } else {
                analyze_code_syntax(&lang, &code)
            };
            Ok(serde_json::to_value(res).unwrap())
        }
        "highlight_markdown_fences" => {
            let fences: Vec<FenceReq> = serde_json::from_value(
                args.get("fences").cloned().unwrap_or(Value::Array(Vec::new())),
            )
            .map_err(|e| e.to_string())?;
            let mut all: Vec<HighlightSpan> = Vec::new();
            with_validation_scope(|| {
                for req in fences {
                    let mut spans = if let Some(ref src_rel) = req.anchor_src {
                        let target = resolve_anchor_file(state, src_rel);
                        if let Some(cf) = target.and_then(|p| get_or_load_file(&p)) {
                            highlight_code_with_anchor(
                                &req.language,
                                &req.code,
                                Some(cf.content.as_str()),
                                req.anchor_start_line,
                            )
                        } else {
                            highlight_code(&req.language, &req.code)
                        }
                    } else {
                        highlight_code(&req.language, &req.code)
                    };
                    for s in &mut spans {
                        s.start_byte += req.byte_offset;
                        s.end_byte += req.byte_offset;
                    }
                    all.extend(spans);
                }
            });
            all.sort_by_key(|s| (s.start_byte, s.end_byte));
            Ok(serde_json::to_value(all).unwrap())
        }
        "get_code_folds" => {
            let lang = str_arg(args, "language")?;
            let code = str_arg(args, "code")?;
            Ok(serde_json::to_value(get_code_folds(&lang, &code)).unwrap())
        }
        "run_proofread_scan" => {
            let root = state.root()?;
            let cur = opt_str_arg(args, "currentDocPath");
            let md = str_arg(args, "markdown")?;
            let issues = with_validation_scope(|| {
                scan_markdown_proofread_with_anchors(
                    &root,
                    &state.ws_config,
                    cur.as_deref(),
                    &md,
                    extract_symbol_source,
                )
            })
            .map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(issues).unwrap())
        }
        "load_f8_highlights" => {
            let root = state.root()?;
            let doc_key = str_arg(args, "docKey")?;
            let entries = load_highlights(&root, &doc_key).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(entries).unwrap())
        }
        "save_f8_highlights" => {
            let root = state.root()?;
            let doc_key = str_arg(args, "docKey")?;
            let entries: Vec<F8HighlightEntry> = serde_json::from_value(
                args.get("entries").cloned().unwrap_or(Value::Array(Vec::new())),
            )
            .map_err(|e| e.to_string())?;
            save_highlights(&root, &doc_key, entries).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "check_doc_anchors" => {
            let root = state.root()?;
            let cur = opt_str_arg(args, "currentDocPath");
            let md = str_arg(args, "markdown")?;
            let res = with_validation_scope(|| {
                check_document_anchors(&root, &state.ws_config, cur.as_deref(), &md, extract_symbol_source)
            });
            Ok(serde_json::to_value(res).unwrap())
        }
        "compute_text_diff" => {
            let old_t = str_arg(args, "oldText")?;
            let new_t = str_arg(args, "newText")?;
            let ctx = opt_usize_arg(args, "contextLines").unwrap_or(2);
            Ok(serde_json::to_value(compute_hunk_diff(&old_t, &new_t, ctx)).unwrap())
        }
        "apply_text_hunks" => {
            let base = str_arg(args, "baseText")?;
            let inc = str_arg(args, "incomingText")?;
            let ids: Vec<String> = serde_json::from_value(
                args.get("acceptedHunkIds").cloned().unwrap_or(Value::Array(Vec::new())),
            )
            .map_err(|e| e.to_string())?;
            let ctx = opt_usize_arg(args, "contextLines").unwrap_or(2);
            Ok(Value::String(apply_selected_hunks(&base, &inc, &ids, ctx)))
        }
        "record_doc_snapshot" => {
            let root = state.root()?;
            let doc_key = str_arg(args, "docKey")?;
            let content = str_arg(args, "content")?;
            let reason = str_arg(args, "reason")?;
            let entry = record_snapshot(&root, &doc_key, &content, &reason).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(entry).unwrap())
        }
        "list_doc_snapshots" => {
            let root = state.root()?;
            let doc_key = str_arg(args, "docKey")?;
            let list = list_snapshots(&root, &doc_key).map_err(|e| e.to_string())?;
            Ok(serde_json::to_value(list).unwrap())
        }
        "read_doc_snapshot" => {
            let root = state.root()?;
            let doc_key = str_arg(args, "docKey")?;
            let snap_id = str_arg(args, "snapshotId")?;
            let content = read_snapshot(&root, &doc_key, &snap_id).map_err(|e| e.to_string())?;
            Ok(Value::String(content))
        }
        "ensure_code_project" => {
            let root = state.root()?;
            if args.get("force").and_then(|v| v.as_bool()).unwrap_or(false) {
                invalidate_workspace(&root);
                state.compile_info = None;
            }
            let info = state.compile_info(&root);
            Ok(serde_json::to_value(info).unwrap())
        }
        "get_code_engine_status" => {
            let status = ClangdStatus {
                available: false,
                running: false,
                binary_path: None,
                mode: "static-fallback".to_string(),
                message: "Tree-sitter + 静态预处理器引擎".to_string(),
            };
            Ok(serde_json::to_value(status).unwrap())
        }
        "analyze_code_semantics" => {
            let code = str_arg(args, "code")?;
            let peer = opt_str_arg(args, "peerCode");
            let lang = str_arg(args, "language")?;
            let rel = opt_str_arg(args, "relPath");
            let abi = build_abi(args, &state.ws_config);
            let out = with_validation_scope(|| {
                if let Ok(root) = state.root() {
                    let proj = state.project_root(&root);
                    let info = state.compile_info(&root);
                    let scope = AnalysisScope::Workspace {
                        workspace_root: &root,
                        project_root: proj.as_deref(),
                        compile_info: &info,
                        clangd: None,
                    };
                    analyze_semantics(
                        scope,
                        &code,
                        peer.as_deref(),
                        &lang,
                        rel.as_deref(),
                        &abi,
                        false,
                    )
                } else {
                    let sysinc = state.shared_sysinc();
                    let scope = AnalysisScope::StandaloneDocument {
                        doc_dir: None,
                        system_include_dirs: &sysinc,
                    };
                    analyze_semantics(
                        scope,
                        &code,
                        peer.as_deref(),
                        &lang,
                        rel.as_deref(),
                        &abi,
                        false,
                    )
                }
            });
            Ok(serde_json::to_value(out).unwrap())
        }
        "lookup_code_symbol" => {
            let symbol_name = str_arg(args, "symbolName")?;
            let code = str_arg(args, "code")?;
            let peer = opt_str_arg(args, "peerCode");
            let lang = str_arg(args, "language")?;
            let rel = opt_str_arg(args, "relPath");
            let line = opt_usize_arg(args, "line");
            let col = opt_usize_arg(args, "col");
            let anchor_src = opt_str_arg(args, "anchorSrc");
            let anchor_start_line = opt_usize_arg(args, "anchorStartLine");
            let abi = build_abi(args, &state.ws_config);
            let out = with_validation_scope(|| {
                if let Ok(root) = state.root() {
                    let proj = state.project_root(&root);
                    let info = state.compile_info(&root);
                    let scope = AnalysisScope::Workspace {
                        workspace_root: &root,
                        project_root: proj.as_deref(),
                        compile_info: &info,
                        clangd: None,
                    };
                    resolve_symbol(ResolveSymbolInput {
                        scope,
                        symbol_name: &symbol_name,
                        code: &code,
                        peer_code: peer.as_deref(),
                        language: &lang,
                        rel_path: rel.as_deref(),
                        line,
                        col,
                        anchor_src: anchor_src.as_deref(),
                        anchor_start_line,
                        abi: &abi,
                    })
                } else {
                    let sysinc = state.shared_sysinc();
                    let scope = AnalysisScope::StandaloneDocument {
                        doc_dir: None,
                        system_include_dirs: &sysinc,
                    };
                    resolve_symbol(ResolveSymbolInput {
                        scope,
                        symbol_name: &symbol_name,
                        code: &code,
                        peer_code: peer.as_deref(),
                        language: &lang,
                        rel_path: rel.as_deref(),
                        line,
                        col,
                        anchor_src: anchor_src.as_deref(),
                        anchor_start_line,
                        abi: &abi,
                    })
                }
            });
            Ok(serde_json::to_value(out).unwrap())
        }
        "find_code_references" => {
            let symbol = str_arg(args, "symbol")?;
            let origin: Option<ReferenceOriginInput> = args
                .get("origin")
                .filter(|v| !v.is_null())
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let dirty_overrides: HashMap<String, String> = args
                .get("dirtyOverrides")
                .filter(|v| !v.is_null())
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let include_markdown = args
                .get("includeMarkdown")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let root = state.root().ok();
            let proj = root.as_deref().and_then(|r| state.project_root(r));
            let refs = with_validation_scope(|| {
                find_references_in_scope(ReferenceSearchOptions {
                    workspace_root: root.as_deref(),
                    project_root: proj.as_deref(),
                    symbol: &symbol,
                    origin: origin.as_ref(),
                    clangd: None,
                    dirty_overrides: &dirty_overrides,
                    include_markdown,
                })
            });
            Ok(serde_json::to_value(refs).unwrap())
        }
        "inspect_source_anchor" => {
            let Ok(root) = state.root() else {
                return Ok(Value::Null);
            };
            let raw_comment = str_arg(args, "rawComment")?;
            let current_doc_path = opt_str_arg(args, "currentDocPath");
            let loc = with_validation_scope(|| {
                inspect_source_anchor_in_scope(
                    &root,
                    &state.ws_config,
                    current_doc_path.as_deref(),
                    &raw_comment,
                )
            });
            Ok(serde_json::to_value(loc).unwrap())
        }
        "list_workspace_symbols" => {
            let root = state.root()?;
            let proj = state.project_root(&root);
            let list = with_validation_scope(|| list_project_symbols(&root, proj.as_deref(), 200));
            Ok(serde_json::to_value(list).unwrap())
        }
        "take_pending_launch_targets" => Ok(json!([])),
        "get_input_method_state" => Ok(Value::Null),
        "reveal_main_window" | "set_window_theme" | "set_window_title" | "open_external_url" => {
            Ok(Value::Null)
        }
        "toggle_window_fullscreen" => Ok(Value::Bool(false)),
        "get_windows_integration_status" => Ok(json!({
            "supported": true,
            "exePath": "EMDE.exe",
            "fileAssocRegistered": false,
            "contextMenuRegistered": false,
            "cliPathRegistered": false,
            "defaultMdProgId": "",
            "defaultMdLabel": "未设置默认程序",
            "isDefaultMd": false
        })),
        other => Err(format!("e2e_bridge: unsupported command `{other}`")),
    }
}

fn resolve_anchor_file(state: &mut BridgeState, src_rel: &str) -> Option<PathBuf> {
    if let Ok(root) = state.root() {
        let proj = state.project_root(&root);
        let info = state.compile_info(&root);
        return resolve_code_anchor_path_in_scope(
            Some(&root),
            proj.as_deref(),
            None,
            &info.system_include_dirs,
            src_rel,
        );
    }
    let sysinc = state.shared_sysinc();
    resolve_code_anchor_path_in_scope(None, None, None, &sysinc, src_rel)
}

fn build_abi(args: &Value, cfg: &WorkspaceConfig) -> AbiSpec {
    let hw_abi = cfg.hardware.as_ref().and_then(|h| h.default_abi.as_ref());
    AbiSpec {
        pointer_bits: args
            .get("abiPointerBits")
            .and_then(|v| v.as_u64())
            .map(|n| n as u8)
            .or_else(|| hw_abi.map(|a| a.pointer_bits))
            .unwrap_or(32),
        endian: opt_str_arg(args, "abiEndian")
            .or_else(|| hw_abi.map(|a| a.endian.as_str().to_string()))
            .unwrap_or_else(|| "little".to_string()),
        pack: opt_usize_arg(args, "abiPack"),
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut sessions: HashMap<String, BridgeState> = HashMap::new();

    for line in stdin.lock().lines() {
        let Ok(raw) = line else { break };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => {
                if req.cmd == "__release_session" {
                    if let Some(st) = sessions.remove(&req.session) {
                        if let Some(ref root) = st.ws_root {
                            invalidate_workspace(root);
                        }
                    }
                    json!({ "ok": true, "data": null })
                } else {
                    let state = sessions.entry(req.session).or_default();
                    match handle(state, &req.cmd, &req.args) {
                        Ok(data) => json!({ "ok": true, "data": data }),
                        Err(err) => json!({ "ok": false, "error": err }),
                    }
                }
            }
            Err(err) => json!({ "ok": false, "error": format!("invalid json: {err}") }),
        };
        if writeln!(out, "{resp}").is_err() || out.flush().is_err() {
            break;
        }
    }
}
