//! Shared Phase 3 hardware orchestration layer used identically by Tauri commands
//! (`commands/hardware.rs`, `commands/document.rs`) and `examples/e2e_bridge.rs`.
//!
//! Keeps `emde-hw` strictly decoupled from `emde-code` while bridging `emde-code` C struct
//! layout analysis into `emde-hw::StructLayoutIr` and enforcing unified path sandboxing.

use crate::state::BinaryBufferStore;
use emde_code::cache::{get_or_load_file, with_validation_scope};
use emde_code::layout::{compute_struct_layouts, AbiSpec, StructLayout};
use emde_code::macros::parse_defines_from_source;
use emde_code::symbols::find_symbol_in_project;
use emde_core::annotation::load_annotation_sidecar;
use emde_core::diagram::read_diagram_source;
use emde_core::export_html::{
    build_self_contained_html, encode_image_data_url, extract_frontmatter_and_body,
    now_exported_timestamp, validate_html_output_path, ExportHtmlResult, FrozenAnnotationPayload,
    FrozenExportPayload,
};
use emde_core::fs::{atomic_write, normalize_slashes, resolve_within_roots};
use emde_core::proofread::ProofreadIssue;
use emde_core::workspace::{merge_frontmatter_overrides, Endianness, WorkspaceConfig};
use emde_hw::calc::{analyze_calc_block, scan_markdown_calc_proofread};
use emde_hw::eda::contract::{
    markdown_has_hw_contract_candidate, verify_markdown_hw_contracts_with_lookup,
};
use emde_hw::eda::{
    discover_eda_files, load_eda_file, EdaComponentHit, EdaNetHit, EdaProjectOverview,
    EdaProjectSummary, EdaRegistry, EdaSearchHit,
};
use emde_hw::hex::convert::HexSelectionInspection;
use emde_hw::hex::diff::{
    compute_hex_diff, compute_hex_diff_with_labels, HexDiffResult, MAX_DIFF_ROWS,
};
use emde_hw::hex::input::{parse_hex_directives_and_body, parse_hex_payload, ParsedHexData};
use emde_hw::hex::{
    analyze_hex_data, inspect_hex_selection, parse_external_file_bytes,
    scan_markdown_hex_proofread, split_inline_hexdiff_body, HexAnalysisOverrides,
    HexAnalysisResult, HexSourceKind, HexSourceMeta, INLINE_HEX_BYTE_LIMIT,
};
use emde_hw::memmap::{analyze_memmap_block, scan_markdown_memmap_proofread};
use emde_hw::svd::reg::{
    decode_reg_block, decode_reg_diff_block, scan_markdown_reg_proofread, RegBlockResult,
    RegDiffResult,
};
use emde_hw::svd::{
    discover_svd_files, load_svd_file_cached, SvdChipSummary, SvdLookupHit, SvdRegisterSearchHit,
    SvdRegistry,
};
use emde_hw::{StructFieldIr, StructLayoutIr};
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

/// Safety ceiling for reading external binary files into memory for CRC/unpack/diff.
const MAX_EXTERNAL_UNPACK_BYTES: usize = 256 * 1024;
const MAX_EXTERNAL_DIFF_BYTES: usize = 4 * 1024 * 1024;

pub struct HwScope<'a> {
    pub ws_root: Option<&'a Path>,
    pub project_root: Option<&'a Path>,
    pub config: &'a WorkspaceConfig,
    pub allowed_roots: &'a [PathBuf],
    pub doc_path: Option<&'a str>,
    pub peer_code: Option<&'a str>,
}

pub fn resolve_scoped_file(scope: &HwScope<'_>, raw_path: &str) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("文件路径为空".to_string());
    }
    if scope.allowed_roots.is_empty() {
        return Err("当前没有已授权的工作区或目录".to_string());
    }
    let root_refs: Vec<&Path> = scope.allowed_roots.iter().map(PathBuf::as_path).collect();
    let input = Path::new(trimmed);

    let mut candidates: Vec<PathBuf> = Vec::new();
    if input.is_absolute() {
        candidates.push(input.to_path_buf());
    } else {
        if let Some(doc) = scope.doc_path {
            let doc_p = Path::new(doc);
            let full_doc = if doc_p.is_absolute() {
                doc_p.to_path_buf()
            } else if let Some(ws) = scope.ws_root {
                ws.join(doc_p)
            } else {
                doc_p.to_path_buf()
            };
            if let Some(parent) = full_doc.parent() {
                candidates.push(parent.join(input));
            }
        }
        if let Some(proj) = scope.project_root {
            candidates.push(proj.join(input));
        }
        if let Some(ws) = scope.ws_root {
            candidates.push(ws.join(input));
        }
    }

    for cand in candidates {
        if let Some(resolved) = resolve_within_roots(&root_refs, &cand) {
            if resolved.is_file() {
                return Ok(resolved);
            }
        }
    }
    Err(format!("未找到或无权访问文件：{trimmed}"))
}

pub fn struct_layout_to_ir(layout: &StructLayout, endian: Endianness) -> StructLayoutIr {
    StructLayoutIr {
        name: layout.name.clone(),
        total_size: layout.total_size,
        alignment: layout.alignment,
        endian,
        fields: layout
            .fields
            .iter()
            .map(|f| StructFieldIr {
                name: f.name.clone(),
                type_name: f.type_name.clone(),
                offset: f.offset,
                size: f.size,
                align: f.align,
                is_padding: f.is_padding,
                array_len: f.array_len,
                bit_width: f.bit_width,
                bit_offset: f.bit_offset,
            })
            .collect(),
    }
}

fn find_struct_in_source(
    code: &str,
    struct_name: &str,
    abi: &AbiSpec,
    endian: Endianness,
) -> Option<StructLayoutIr> {
    let mut defines = HashMap::new();
    parse_defines_from_source(code, None, &mut defines);
    let layouts = compute_struct_layouts(code, abi, &defines);
    layouts
        .into_iter()
        .find(|l| l.name == struct_name)
        .map(|l| struct_layout_to_ir(&l, endian))
}

/// Resolve a C `struct` / `typedef struct` definition across explicit header path, peer C blocks
/// in the current document, or workspace source files, and convert into `StructLayoutIr`.
pub fn resolve_bound_struct_ir(
    scope: &HwScope<'_>,
    struct_name: &str,
    from_file: Option<&str>,
    endian_override: Option<Endianness>,
    packed_override: Option<bool>,
) -> Option<StructLayoutIr> {
    let hw_abi = scope
        .config
        .hardware
        .as_ref()
        .and_then(|h| h.default_abi.as_ref());
    let endian = endian_override
        .or_else(|| hw_abi.map(|a| a.endian))
        .unwrap_or(Endianness::Little);
    let abi = AbiSpec {
        pointer_bits: hw_abi.map(|a| a.pointer_bits).unwrap_or(32),
        endian: endian.as_str().to_string(),
        pack: if packed_override == Some(true) {
            Some(1)
        } else {
            None
        },
    };

    // 1. Explicit `from:` header file (routed through FILE_CACHE)
    if let Some(file_hint) = from_file {
        if let Ok(resolved) = resolve_scoped_file(scope, file_hint) {
            if let Some(cf) = get_or_load_file(&resolved) {
                if let Some(ir) = find_struct_in_source(&cf.content, struct_name, &abi, endian) {
                    return Some(ir);
                }
            }
        }
    }

    // 2. Peer C/C++ blocks in the active Markdown document
    if let Some(peer) = scope.peer_code {
        if let Some(ir) = find_struct_in_source(peer, struct_name, &abi, endian) {
            return Some(ir);
        }
    }

    // 3. Configured `defaultHeaders` and workspace-wide symbol lookup
    if let Some(ws_root) = scope.ws_root {
        if let Some(code_cfg) = scope.config.code.as_ref() {
            for hdr in &code_cfg.default_headers {
                if let Ok(resolved) = resolve_scoped_file(scope, hdr) {
                    if let Some(cf) = get_or_load_file(&resolved) {
                        if let Some(ir) =
                            find_struct_in_source(&cf.content, struct_name, &abi, endian)
                        {
                            return Some(ir);
                        }
                    }
                }
            }
        }

        if let Some(loc) = find_symbol_in_project(
            ws_root,
            scope.project_root,
            struct_name,
            scope.peer_code,
            "c",
        ) {
            let candidate = PathBuf::from(&loc.file_path);
            let root_refs: Vec<&Path> = scope.allowed_roots.iter().map(PathBuf::as_path).collect();
            if let Some(safe) = resolve_within_roots(&root_refs, &candidate) {
                if let Some(cf) = get_or_load_file(&safe) {
                    if let Some(ir) = find_struct_in_source(&cf.content, struct_name, &abi, endian)
                    {
                        return Some(ir);
                    }
                }
            }
        }
    }

    None
}

fn read_bounded_slice(path: &Path, offset: u64, max_len: usize) -> Result<(Vec<u8>, u64), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取文件元数据失败：{e}"))?;
    let file_size = meta.len();
    if offset >= file_size {
        return Ok((Vec::new(), 0));
    }
    let available = file_size - offset;
    let to_read = (available as usize).min(max_len);
    let mut file = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("定位偏移失败：{e}"))?;
    let mut buf = Vec::with_capacity(to_read);
    file.take(to_read as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取字节失败：{e}"))?;
    Ok((buf, available))
}

/// Analyze a ```` ```hex ```` block, supporting inline text, C arrays, Intel HEX,
/// `# file:` external binary sources (with Raw Bytes pagination for >64 KB), C struct bindings,
/// extended `# fields:` DSL, and CRC verification.
pub fn analyze_hex_block_service(
    scope: &HwScope<'_>,
    raw_code: &str,
    overrides: Option<&HexAnalysisOverrides>,
    binary_store: &mut BinaryBufferStore,
) -> Result<HexAnalysisResult, String> {
    analyze_hex_block_with_opener(scope, raw_code, overrides, |path, full_size| {
        Ok(binary_store.open(path, full_size))
    })
}

/// Same as `analyze_hex_block_service`, accepting an `open_binary` callback so callers can
/// acquire `AppState.binary_buffers` ONLY for the microsecond handle insertion rather than
/// holding the mutex across disk I/O and struct symbol resolution.
pub fn analyze_hex_block_with_opener<F>(
    scope: &HwScope<'_>,
    raw_code: &str,
    overrides: Option<&HexAnalysisOverrides>,
    open_binary: F,
) -> Result<HexAnalysisResult, String>
where
    F: FnOnce(PathBuf, u64) -> Result<String, String>,
{
    let (directives, body) = parse_hex_directives_and_body(raw_code);

    let needs_sample_bytes = directives.fields_dsl.is_some()
        || directives.bind.is_some()
        || !directives.verifies.is_empty()
        || overrides.is_some_and(|o| {
            o.struct_name
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || o.verify_algorithm
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
        });

    let (parsed, meta) = if let Some(ref file_dir) = directives.file {
        let resolved = resolve_scoped_file(scope, &file_dir.path)?;
        let file_meta =
            std::fs::metadata(&resolved).map_err(|e| format!("读取文件属性失败：{e}"))?;
        let full_size = file_meta.len();
        let file_offset = file_dir.offset.unwrap_or(0).min(full_size);
        let available = full_size.saturating_sub(file_offset);
        let logical_len = match file_dir.length {
            Some(lim) => available.min(lim as u64),
            None => available,
        };

        // Fast path for >64 KiB raw binary files with no struct/DSL/CRC directives:
        // peek only 1 byte to rule out Intel HEX instead of reading 256 KiB from disk!
        let mut fast_raw_binary = false;
        if logical_len as usize > INLINE_HEX_BYTE_LIMIT && !needs_sample_bytes {
            let (peek, _) = read_bounded_slice(&resolved, file_offset, 1)?;
            if peek.first() != Some(&b':') {
                fast_raw_binary = true;
            }
        }

        if fast_raw_binary {
            let binary_handle = Some(open_binary(resolved, full_size)?);
            (
                ParsedHexData {
                    bytes: Vec::new(),
                    base_address: file_offset,
                    segments: Vec::new(),
                    is_intel_hex: false,
                    warnings: Vec::new(),
                },
                HexSourceMeta {
                    source_kind: HexSourceKind::ExternalBinary,
                    total_bytes: logical_len,
                    binary_handle,
                    file_offset,
                },
            )
        } else {
            let sample_cap = (logical_len as usize).min(MAX_EXTERNAL_UNPACK_BYTES);
            let (sample_bytes, _) = read_bounded_slice(&resolved, file_offset, sample_cap)?;
            let parsed = parse_external_file_bytes(sample_bytes, file_offset);

            if parsed.is_intel_hex {
                let total_bytes = parsed.bytes.len() as u64;
                (
                    parsed,
                    HexSourceMeta {
                        source_kind: HexSourceKind::IntelHex,
                        total_bytes,
                        binary_handle: None,
                        file_offset: 0,
                    },
                )
            } else {
                let binary_handle = if logical_len as usize > INLINE_HEX_BYTE_LIMIT {
                    Some(open_binary(resolved, full_size)?)
                } else {
                    None
                };
                (
                    parsed,
                    HexSourceMeta {
                        source_kind: HexSourceKind::ExternalBinary,
                        total_bytes: logical_len,
                        binary_handle,
                        file_offset,
                    },
                )
            }
        }
    } else {
        let parsed = parse_hex_payload(&body);
        let total_bytes = parsed.bytes.len() as u64;
        let source_kind = if parsed.is_intel_hex {
            HexSourceKind::IntelHex
        } else {
            HexSourceKind::Inline
        };
        (
            parsed,
            HexSourceMeta {
                source_kind,
                total_bytes,
                binary_handle: None,
                file_offset: 0,
            },
        )
    };

    let bound_name = overrides
        .and_then(|o| o.struct_name.as_deref())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| directives.bind.as_ref().map(|b| b.struct_name.as_str()));

    let struct_ir = bound_name.and_then(|name| {
        let from_file = directives
            .bind
            .as_ref()
            .and_then(|b| b.from_file.as_deref());
        let endian = overrides
            .and_then(|o| o.endian)
            .or_else(|| directives.bind.as_ref().and_then(|b| b.endian))
            .or(directives.endian);
        let packed = overrides
            .and_then(|o| o.packed)
            .or_else(|| directives.bind.as_ref().and_then(|b| b.packed));
        with_validation_scope(|| resolve_bound_struct_ir(scope, name, from_file, endian, packed))
    });

    Ok(analyze_hex_data(
        directives,
        parsed,
        meta,
        struct_ir.as_ref(),
        overrides,
    ))
}

/// Analyze a ```` ```hexdiff ```` block (inline `---` split or `# left:` / `# right:` external files).
pub fn analyze_hex_diff_service(
    scope: &HwScope<'_>,
    raw_code: &str,
) -> Result<HexDiffResult, String> {
    let (directives, body) = parse_hex_directives_and_body(raw_code);
    if let (Some(ref left_ref), Some(ref right_ref)) =
        (&directives.left_file, &directives.right_file)
    {
        let left_path = resolve_scoped_file(scope, left_ref)?;
        let right_path = resolve_scoped_file(scope, right_ref)?;
        let (l_peek, _) = read_bounded_slice(&left_path, 0, 1)?;
        let (r_peek, _) = read_bounded_slice(&right_path, 0, 1)?;
        let both_ihex = l_peek.first() == Some(&b':') && r_peek.first() == Some(&b':');
        let read_cap = if both_ihex {
            MAX_EXTERNAL_DIFF_BYTES
        } else {
            (MAX_DIFF_ROWS * 16).min(MAX_EXTERNAL_DIFF_BYTES)
        };
        let (left_bytes, _) = read_bounded_slice(&left_path, 0, read_cap)?;
        let (right_bytes, _) = read_bounded_slice(&right_path, 0, read_cap)?;
        let left_parsed = parse_external_file_bytes(left_bytes, 0);
        let right_parsed = parse_external_file_bytes(right_bytes, 0);
        return Ok(compute_hex_diff(
            &left_parsed,
            &right_parsed,
            left_ref.clone(),
            right_ref.clone(),
        ));
    }

    let (left_body, right_body) = split_inline_hexdiff_body(&body);
    let left_parsed = parse_hex_payload(&left_body);
    let right_parsed = parse_hex_payload(&right_body);
    Ok(compute_hex_diff_with_labels(
        &left_parsed,
        &right_parsed,
        "A".to_string(),
        "B".to_string(),
        false,
    ))
}

/// Inspect 1..8 selected bytes from either an inline buffer or an already-resolved `(path, size)`
/// pair so callers can drop `BinaryBufferStore` mutex guards before performing disk I/O.
pub fn inspect_hex_selection_resolved(
    bytes: Option<&[u8]>,
    resolved_file: Option<(&Path, u64)>,
    offset: u64,
    length: usize,
    endian: Endianness,
) -> Result<HexSelectionInspection, String> {
    if let Some(inline) = bytes.filter(|b| !b.is_empty()) {
        let take_len = length.clamp(1, 8).min(inline.len());
        return Ok(inspect_hex_selection(
            &inline[..take_len],
            offset as usize,
            endian,
        ));
    }

    let (path, size) = resolved_file.ok_or_else(|| "缺少字节数据或二进制句柄".to_string())?;
    if offset >= size {
        return Ok(inspect_hex_selection(&[], offset as usize, endian));
    }
    let want = length.clamp(1, 8).min((size - offset) as usize);
    let (slice, _) = read_bounded_slice(path, offset, want)?;
    Ok(inspect_hex_selection(&slice, offset as usize, endian))
}

/// Inspect 1..8 selected bytes (inline or fetched from an opened `BinaryBufferStore` handle).
pub fn inspect_hex_selection_service(
    bytes: Option<&[u8]>,
    binary_handle: Option<&str>,
    offset: u64,
    length: usize,
    endian: Endianness,
    binary_store: &mut BinaryBufferStore,
) -> Result<HexSelectionInspection, String> {
    let resolved = if bytes.is_some_and(|b| !b.is_empty()) {
        None
    } else {
        let handle = binary_handle.ok_or_else(|| "缺少字节数据或二进制句柄".to_string())?;
        let entry = binary_store
            .get(handle)
            .ok_or_else(|| format!("无效或已关闭的二进制句柄：{handle}"))?;
        Some(entry)
    };
    inspect_hex_selection_resolved(
        bytes,
        resolved.as_ref().map(|(p, sz)| (p.as_path(), *sz)),
        offset,
        length,
        endian,
    )
}

/// Extract concatenated C/C++ fenced code blocks from Markdown for `# bind:` peer struct lookup.
pub fn extract_peer_c_code_from_markdown(markdown: &str) -> String {
    let mut out = String::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        let fence_ch = if trimmed.starts_with("```") {
            '`'
        } else if trimmed.starts_with("~~~") {
            '~'
        } else {
            i += 1;
            continue;
        };
        let fence_len = trimmed.chars().take_while(|&c| c == fence_ch).count();
        let lang = trimmed[fence_len..]
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        i += 1;
        let is_c = matches!(lang.as_str(), "c" | "h" | "cpp" | "cc" | "cxx" | "hpp");
        while i < lines.len() {
            let l_trim = lines[i].trim_start();
            let close_len = l_trim.chars().take_while(|&c| c == fence_ch).count();
            if close_len >= fence_len && l_trim[close_len..].trim().is_empty() {
                i += 1;
                break;
            }
            if is_c {
                out.push_str(lines[i]);
                out.push('\n');
            }
            i += 1;
        }
    }
    out
}

/// Scan Markdown `hex` blocks for Proofread Mode (CRC failures, missing bound structs, truncations).
pub fn scan_hex_proofread_issues(scope: &HwScope<'_>, markdown: &str) -> Vec<ProofreadIssue> {
    let peer_code = extract_peer_c_code_from_markdown(markdown);
    let enriched = HwScope {
        peer_code: if peer_code.is_empty() {
            scope.peer_code
        } else {
            Some(peer_code.as_str())
        },
        ..*scope
    };

    let findings = scan_markdown_hex_proofread(markdown, |name, from, endian, packed| {
        resolve_bound_struct_ir(&enriched, name, from, endian, packed)
    });

    findings
        .into_iter()
        .enumerate()
        .map(|(i, f)| ProofreadIssue {
            id: format!("hw-hex-{}-{i}", f.line),
            severity: f.severity,
            category: "hw_hex".to_string(),
            line: f.line,
            title: f.title,
            detail: f.detail,
        })
        .collect()
}

/* ==================== Phase 3.2: SVD & Register Services ==================== */

fn svd_cache_dir(ws_root: Option<&Path>) -> Option<PathBuf> {
    ws_root.map(|ws| ws.join(".emde").join("cache"))
}

/// Lazily discover (once per epoch, with negative-caching for 0-SVD workspaces) and load
/// ONLY the hinted `.svd` or the first discovered `.svd` chip on demand.
pub fn ensure_svd_loaded_service(
    scope: &HwScope<'_>,
    extra_hints: &[String],
    registry: &mut SvdRegistry,
    epoch: u64,
) -> Result<Vec<SvdChipSummary>, String> {
    if registry.epoch != epoch {
        registry.clear();
        registry.epoch = epoch;
    }

    if !registry.is_discovered_for(epoch, extra_hints) {
        let paths = discover_svd_files(
            scope.ws_root,
            scope.project_root,
            scope.config,
            scope.allowed_roots,
            extra_hints,
        );
        registry.record_discovered(epoch, paths, extra_hints, scope.ws_root);
    }

    let cache = svd_cache_dir(scope.ws_root);
    let mut to_load: Vec<PathBuf> = Vec::new();
    for h in extra_hints {
        if let Some(p) = registry.find_unloaded_discovered_path(Some(h)) {
            if !to_load.contains(&p) {
                to_load.push(p);
            }
        }
    }
    if to_load.is_empty() && registry.is_empty() {
        if let Some(p) = registry.find_unloaded_discovered_path(None) {
            to_load.push(p);
        }
    }
    for svd_path in to_load {
        if let Ok(loaded) = load_svd_file_cached(&svd_path, cache.as_deref(), scope.ws_root) {
            registry.upsert_chip(loaded, false);
        }
    }

    Ok(registry.summaries())
}

/// RwLock-friendly lazy SVD loader: runs all filesystem discovery and XML parsing outside
/// `registry.write()` under `load_lock` so concurrent readers (`lookup_svd_register`,
/// `list_svd_chips`, `list_svd_peripherals`) never block on disk/XML work.
/// Returns `(summaries, loaded_any_new_chip)`.
pub fn ensure_svd_loaded_rw(
    scope: &HwScope<'_>,
    extra_hints: &[String],
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<(Vec<SvdChipSummary>, bool), String> {
    // Fast read-only check: zero disk walk, zero write lock!
    {
        let reg = registry.read().map_err(|e| e.to_string())?;
        if reg.is_discovered_for(epoch, extra_hints) {
            let needs_hint_load = extra_hints
                .iter()
                .any(|h| reg.find_unloaded_discovered_path(Some(h)).is_some());
            let needs_first_load = reg.is_empty() && !reg.discovered.is_empty();
            if !needs_hint_load && !needs_first_load {
                return Ok((reg.summaries(), false));
            }
        }
    }

    let _load_guard = load_lock.lock().map_err(|e| e.to_string())?;

    // Double-check after acquiring `load_lock`
    let need_discovery = {
        let reg = registry.read().map_err(|e| e.to_string())?;
        !reg.is_discovered_for(epoch, extra_hints)
    };
    if need_discovery {
        // Disk walk strictly outside `registry.write()`
        let paths = discover_svd_files(
            scope.ws_root,
            scope.project_root,
            scope.config,
            scope.allowed_roots,
            extra_hints,
        );
        let mut reg = registry.write().map_err(|e| e.to_string())?;
        reg.record_discovered(epoch, paths, extra_hints, scope.ws_root);
    }

    let to_load: Vec<PathBuf> = {
        let reg = registry.read().map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for h in extra_hints {
            if let Some(p) = reg.find_unloaded_discovered_path(Some(h)) {
                if !paths.contains(&p) {
                    paths.push(p);
                }
            }
        }
        if paths.is_empty() && reg.is_empty() {
            if let Some(p) = reg.find_unloaded_discovered_path(None) {
                paths.push(p);
            }
        }
        paths
    };

    if to_load.is_empty() {
        let reg = registry.read().map_err(|e| e.to_string())?;
        return Ok((reg.summaries(), false));
    }

    // Parse XML / load disk cache strictly outside `registry.write()`
    let cache = svd_cache_dir(scope.ws_root);
    let mut loaded_chips = Vec::with_capacity(to_load.len());
    for svd_path in to_load {
        if let Ok(loaded) = load_svd_file_cached(&svd_path, cache.as_deref(), scope.ws_root) {
            loaded_chips.push(loaded);
        }
    }

    let mut reg = registry.write().map_err(|e| e.to_string())?;
    if reg.epoch != epoch {
        return Ok((reg.summaries(), false));
    }
    let loaded_any = !loaded_chips.is_empty();
    for chip in loaded_chips {
        reg.upsert_chip(chip, false);
    }
    Ok((reg.summaries(), loaded_any))
}

/// Explicitly mount a user-chosen `.svd` file (works even in standalone mode without a workspace).
pub fn mount_svd_file_service(
    svd_path: &Path,
    ws_root: Option<&Path>,
    registry: &mut SvdRegistry,
    epoch: u64,
) -> Result<Vec<SvdChipSummary>, String> {
    if !svd_path.is_file() {
        return Err(format!("SVD 文件不存在：{}", svd_path.display()));
    }
    if registry.epoch != epoch {
        registry.epoch = epoch;
    }
    let cache = svd_cache_dir(ws_root);
    let loaded = load_svd_file_cached(svd_path, cache.as_deref(), ws_root)?;
    registry.upsert_chip(loaded, true);
    Ok(registry.summaries())
}

/// RwLock-friendly explicit mount: parses XML outside `registry.write()`.
pub fn mount_svd_file_rw(
    svd_path: &Path,
    ws_root: Option<&Path>,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<Vec<SvdChipSummary>, String> {
    if !svd_path.is_file() {
        return Err(format!("SVD 文件不存在：{}", svd_path.display()));
    }
    let _load_guard = load_lock.lock().map_err(|e| e.to_string())?;
    let cache = svd_cache_dir(ws_root);
    let loaded = load_svd_file_cached(svd_path, cache.as_deref(), ws_root)?;
    let mut reg = registry.write().map_err(|e| e.to_string())?;
    if reg.epoch != epoch {
        reg.epoch = epoch;
    }
    reg.upsert_chip(loaded, true);
    Ok(reg.summaries())
}

/// Switch active SVD chip, lazily parsing the `.svd` on demand if it was discovered but not yet loaded.
pub fn set_active_svd_chip_service(
    chip_id_or_name: &str,
    ws_root: Option<&Path>,
    registry: &mut SvdRegistry,
) -> Result<Vec<SvdChipSummary>, String> {
    if registry.set_active_chip(chip_id_or_name) {
        return Ok(registry.summaries());
    }
    if let Some(unloaded) = registry.find_unloaded_discovered_path(Some(chip_id_or_name)) {
        let cache = svd_cache_dir(ws_root);
        let loaded = load_svd_file_cached(&unloaded, cache.as_deref(), ws_root)?;
        registry.upsert_chip(loaded, true);
        return Ok(registry.summaries());
    }
    Err(format!("未找到已加载的 SVD 芯片：{chip_id_or_name}"))
}

/// RwLock-friendly active chip switch with lazy on-demand parse outside `registry.write()`.
pub fn set_active_svd_chip_rw(
    chip_id_or_name: &str,
    ws_root: Option<&Path>,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
) -> Result<(Vec<SvdChipSummary>, bool), String> {
    {
        let mut reg = registry.write().map_err(|e| e.to_string())?;
        if reg.set_active_chip(chip_id_or_name) {
            return Ok((reg.summaries(), false));
        }
    }
    let _load_guard = load_lock.lock().map_err(|e| e.to_string())?;
    let unloaded = {
        let reg = registry.read().map_err(|e| e.to_string())?;
        reg.find_unloaded_discovered_path(Some(chip_id_or_name))
    };
    let Some(svd_path) = unloaded else {
        return Err(format!("未找到已加载的 SVD 芯片：{chip_id_or_name}"));
    };
    let cache = svd_cache_dir(ws_root);
    let loaded = load_svd_file_cached(&svd_path, cache.as_deref(), ws_root)?;
    let mut reg = registry.write().map_err(|e| e.to_string())?;
    reg.upsert_chip(loaded, true);
    Ok((reg.summaries(), true))
}

fn extract_svd_hint_from_block(code: &str) -> Option<String> {
    for line in code.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix('#') {
            if let Some((k, v)) = rest.split_once(':') {
                if matches!(k.trim().to_ascii_lowercase().as_str(), "svd" | "chip") {
                    let s = v.trim().trim_matches('"').trim_matches('\'');
                    if !s.is_empty() && !s.eq_ignore_ascii_case("auto") {
                        return Some(s.to_string());
                    }
                }
            }
        }
    }
    None
}

pub fn analyze_reg_block_service(
    scope: &HwScope<'_>,
    code: &str,
    registry: &mut SvdRegistry,
    epoch: u64,
) -> Result<RegBlockResult, String> {
    let hints: Vec<String> = extract_svd_hint_from_block(code).into_iter().collect();
    let _ = ensure_svd_loaded_service(scope, &hints, registry, epoch);
    Ok(decode_reg_block(code, registry))
}

pub fn analyze_reg_block_rw(
    scope: &HwScope<'_>,
    code: &str,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<(RegBlockResult, bool), String> {
    let hints: Vec<String> = extract_svd_hint_from_block(code).into_iter().collect();
    let (_, loaded_new) = ensure_svd_loaded_rw(scope, &hints, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok((decode_reg_block(code, &reg), loaded_new))
}

pub fn analyze_reg_diff_service(
    scope: &HwScope<'_>,
    code: &str,
    registry: &mut SvdRegistry,
    epoch: u64,
) -> Result<RegDiffResult, String> {
    let hints: Vec<String> = extract_svd_hint_from_block(code).into_iter().collect();
    let _ = ensure_svd_loaded_service(scope, &hints, registry, epoch);
    Ok(decode_reg_diff_block(code, registry))
}

pub fn analyze_reg_diff_rw(
    scope: &HwScope<'_>,
    code: &str,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<(RegDiffResult, bool), String> {
    let hints: Vec<String> = extract_svd_hint_from_block(code).into_iter().collect();
    let (_, loaded_new) = ensure_svd_loaded_rw(scope, &hints, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok((decode_reg_diff_block(code, &reg), loaded_new))
}

pub fn lookup_svd_register_service(
    scope: &HwScope<'_>,
    query: &str,
    chip_hint: Option<&str>,
    registry: &mut SvdRegistry,
    epoch: u64,
) -> Option<SvdLookupHit> {
    let hints: Vec<String> = chip_hint
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
        .map(ToString::to_string)
        .into_iter()
        .collect();
    let _ = ensure_svd_loaded_service(scope, &hints, registry, epoch);
    registry.lookup(query, chip_hint)
}

pub fn lookup_svd_register_rw(
    scope: &HwScope<'_>,
    query: &str,
    chip_hint: Option<&str>,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<(Option<SvdLookupHit>, bool), String> {
    let hints: Vec<String> = chip_hint
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
        .map(ToString::to_string)
        .into_iter()
        .collect();
    // Ultra-fast read-only path (covers both cached hits and negative-cached 0-SVD workspaces!)
    {
        let reg = registry.read().map_err(|e| e.to_string())?;
        if reg.is_discovered_for(epoch, &hints) {
            if let Some(hit) = reg.lookup(query, chip_hint) {
                return Ok((Some(hit), false));
            }
            let needs_load = hints
                .iter()
                .any(|h| reg.find_unloaded_discovered_path(Some(h)).is_some())
                || (reg.is_empty() && !reg.discovered.is_empty());
            if !needs_load {
                return Ok((None, false));
            }
        }
    }
    let (_, loaded_new) = ensure_svd_loaded_rw(scope, &hints, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok((reg.lookup(query, chip_hint), loaded_new))
}

pub fn scan_memmap_and_calc_proofread_issues(markdown: &str) -> Vec<ProofreadIssue> {
    let mut out = Vec::new();
    for (i, f) in scan_markdown_memmap_proofread(markdown).into_iter().enumerate() {
        out.push(ProofreadIssue {
            id: format!("hw-memmap-{}-{i}", f.line),
            severity: f.severity,
            category: "hw_memmap".to_string(),
            line: f.line,
            title: f.title,
            detail: f.detail,
        });
    }
    for (i, f) in scan_markdown_calc_proofread(markdown).into_iter().enumerate() {
        out.push(ProofreadIssue {
            id: format!("hw-calc-{}-{i}", f.line),
            severity: f.severity,
            category: "hw_calc".to_string(),
            line: f.line,
            title: f.title,
            detail: f.detail,
        });
    }
    out
}

/* ==================== Phase 4.3 & 4.4: EasyEDA Netlist, Contracts & Cross-Search ==================== */

pub fn ensure_eda_loaded_service(
    scope: &HwScope<'_>,
    registry: &mut EdaRegistry,
    epoch: u64,
) -> Result<Vec<EdaProjectSummary>, String> {
    if registry.is_discovered_for(epoch) {
        return Ok(registry.summaries());
    }
    registry.clear();
    registry.epoch = epoch;
    let discovered = discover_eda_files(
        scope.ws_root,
        scope.project_root,
        scope.config,
        scope.allowed_roots,
    );
    registry.discovered = discovered.clone();
    registry.discovered_for_epoch = Some(epoch);
    for path in discovered {
        if let Ok(proj) = load_eda_file(&path, scope.ws_root) {
            registry.upsert_project(proj, false);
        }
    }
    Ok(registry.summaries())
}

pub fn ensure_eda_loaded_rw(
    scope: &HwScope<'_>,
    registry: &RwLock<EdaRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<(Vec<EdaProjectSummary>, bool), String> {
    {
        let reg = registry.read().map_err(|e| e.to_string())?;
        if reg.is_discovered_for(epoch) {
            return Ok((reg.summaries(), false));
        }
    }
    let _guard = load_lock.lock().map_err(|e| e.to_string())?;
    {
        let reg = registry.read().map_err(|e| e.to_string())?;
        if reg.is_discovered_for(epoch) {
            return Ok((reg.summaries(), false));
        }
    }
    let discovered = discover_eda_files(
        scope.ws_root,
        scope.project_root,
        scope.config,
        scope.allowed_roots,
    );
    let mut loaded = Vec::with_capacity(discovered.len());
    for path in &discovered {
        if let Ok(proj) = load_eda_file(path, scope.ws_root) {
            loaded.push(proj);
        }
    }
    let mut reg = registry.write().map_err(|e| e.to_string())?;
    reg.clear();
    reg.epoch = epoch;
    reg.discovered = discovered;
    reg.discovered_for_epoch = Some(epoch);
    let any_loaded = !loaded.is_empty();
    for proj in loaded {
        reg.upsert_project(proj, false);
    }
    Ok((reg.summaries(), any_loaded))
}

pub fn get_eda_project_overview_rw(
    scope: &HwScope<'_>,
    project_hint: Option<&str>,
    registry: &RwLock<EdaRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<Option<EdaProjectOverview>, String> {
    let _ = ensure_eda_loaded_rw(scope, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok(reg.project_overview(project_hint))
}

pub fn lookup_eda_component_rw(
    scope: &HwScope<'_>,
    designator: &str,
    project_hint: Option<&str>,
    registry: &RwLock<EdaRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<Option<EdaComponentHit>, String> {
    let _ = ensure_eda_loaded_rw(scope, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok(reg.lookup_component(designator, project_hint))
}

pub fn lookup_eda_net_rw(
    scope: &HwScope<'_>,
    net_name: &str,
    project_hint: Option<&str>,
    registry: &RwLock<EdaRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<Option<EdaNetHit>, String> {
    let _ = ensure_eda_loaded_rw(scope, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok(reg.lookup_net(net_name, project_hint))
}

pub fn search_eda_symbols_rw(
    scope: &HwScope<'_>,
    query: &str,
    limit: usize,
    registry: &RwLock<EdaRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<Vec<EdaSearchHit>, String> {
    let _ = ensure_eda_loaded_rw(scope, registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok(reg.search_symbols(query, limit))
}

pub fn search_svd_registers_rw(
    scope: &HwScope<'_>,
    query: &str,
    limit: usize,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<Vec<SvdRegisterSearchHit>, String> {
    let _ = ensure_svd_loaded_rw(scope, &[], registry, load_lock, epoch)?;
    let reg = registry.read().map_err(|e| e.to_string())?;
    Ok(reg.search_registers(query, limit))
}

fn load_contract_c_macros_shared(
    scope: &HwScope<'_>,
) -> Option<std::sync::Arc<HashMap<String, emde_code::macros::MacroDef>>> {
    let ws = scope.ws_root.or(scope.project_root)?;
    Some(emde_code::macros::collect_project_defines_shared(
        ws,
        scope.project_root,
        &[],
        None,
    ))
}

pub fn scan_hw_contract_proofread_issues(
    scope: &HwScope<'_>,
    markdown: &str,
    registry: &mut EdaRegistry,
    epoch: u64,
) -> Vec<ProofreadIssue> {
    let (has_table, has_macro_col) = markdown_has_hw_contract_candidate(markdown);
    if !has_table {
        return Vec::new();
    }
    let _ = ensure_eda_loaded_service(scope, registry, epoch);
    if registry.is_empty() {
        return Vec::new();
    }
    let defines = if has_macro_col {
        load_contract_c_macros_shared(scope)
    } else {
        None
    };
    let has_macros = defines.as_ref().is_some_and(|d| !d.is_empty());
    verify_markdown_hw_contracts_with_lookup(markdown, registry, has_macros, |name| {
        defines.as_ref().is_some_and(|d| d.contains_key(name))
    })
    .into_iter()
    .enumerate()
    .map(|(i, f)| ProofreadIssue {
        id: format!("hw-contract-{}-{i}", f.line),
        severity: f.severity,
        category: "hw_contract".to_string(),
        line: f.line,
        title: f.title,
        detail: f.detail,
    })
    .collect()
}

pub fn scan_hw_contract_proofread_issues_rw(
    scope: &HwScope<'_>,
    markdown: &str,
    registry: &RwLock<EdaRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Vec<ProofreadIssue> {
    let (has_table, has_macro_col) = markdown_has_hw_contract_candidate(markdown);
    if !has_table {
        return Vec::new();
    }
    if ensure_eda_loaded_rw(scope, registry, load_lock, epoch).is_err() {
        return Vec::new();
    }
    // Check emptiness quickly without holding the read lock across project macro collection
    {
        let Ok(reg) = registry.read() else {
            return Vec::new();
        };
        if reg.is_empty() {
            return Vec::new();
        }
    }
    let defines = if has_macro_col {
        load_contract_c_macros_shared(scope)
    } else {
        None
    };
    let has_macros = defines.as_ref().is_some_and(|d| !d.is_empty());
    let Ok(reg) = registry.read() else {
        return Vec::new();
    };
    if reg.is_empty() {
        return Vec::new();
    }
    verify_markdown_hw_contracts_with_lookup(markdown, &reg, has_macros, |name| {
        defines.as_ref().is_some_and(|d| d.contains_key(name))
    })
    .into_iter()
    .enumerate()
    .map(|(i, f)| ProofreadIssue {
        id: format!("hw-contract-{}-{i}", f.line),
        severity: f.severity,
        category: "hw_contract".to_string(),
        line: f.line,
        title: f.title,
        detail: f.detail,
    })
    .collect()
}

/// Atomically persist an exported PNG fallback snapshot from `easyeda-viewer` into the authorized
/// workspace path referenced by `![alt](fallback.png#emde-eda=...)`.
pub fn save_eda_fallback_png_service(
    scope: &HwScope<'_>,
    raw_target_path: &str,
    png_base64: &str,
) -> Result<String, String> {
    let trimmed = raw_target_path.split('#').next().unwrap_or(raw_target_path).trim();
    if trimmed.is_empty() {
        return Err("静态降级图目标路径为空".to_string());
    }
    if !trimmed.to_ascii_lowercase().ends_with(".png") {
        return Err("静态降级图必须以 .png 结尾".to_string());
    }
    if scope.allowed_roots.is_empty() {
        return Err("当前没有已授权的工作区目录".to_string());
    }
    let candidate = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else if let Some(doc) = scope.doc_path {
        let doc_p = Path::new(doc);
        let full_doc = if doc_p.is_absolute() {
            doc_p.to_path_buf()
        } else if let Some(ws) = scope.ws_root {
            ws.join(doc_p)
        } else {
            doc_p.to_path_buf()
        };
        full_doc
            .parent()
            .map(|p| p.join(trimmed))
            .unwrap_or_else(|| PathBuf::from(trimmed))
    } else if let Some(ws) = scope.ws_root {
        ws.join(trimmed)
    } else {
        return Err("相对路径需要已打开的工作区".to_string());
    };

    let root_refs: Vec<&Path> = scope.allowed_roots.iter().map(PathBuf::as_path).collect();
    let safe_path = resolve_within_roots(&root_refs, &candidate)
        .ok_or_else(|| format!("拒绝写入工作区范围外的路径：{trimmed}"))?;
    let payload = png_base64
        .split_once("base64,")
        .map(|(_, b)| b)
        .unwrap_or(png_base64)
        .trim();
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, payload)
        .map_err(|e| format!("PNG Base64 解码失败：{e}"))?;
    if bytes.is_empty() || bytes.len() > 16 * 1024 * 1024 {
        return Err("PNG 数据为空或超过 16 MiB 上限".to_string());
    }
    if let Some(parent) = safe_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    atomic_write(&safe_path, &bytes).map_err(|e| format!("保存静态降级图失败：{e}"))?;
    Ok(normalize_slashes(&safe_path))
}

pub fn markdown_has_reg_blocks(markdown: &str) -> bool {
    for line in markdown.lines() {
        let t = line.trim_start();
        if let Some(rest) = t.strip_prefix("```").or_else(|| t.strip_prefix("~~~")) {
            let lang = rest.split_whitespace().next().unwrap_or("");
            if lang.eq_ignore_ascii_case("reg") || lang.eq_ignore_ascii_case("regdiff") {
                return true;
            }
        }
    }
    false
}

pub fn scan_reg_proofread_issues(
    scope: &HwScope<'_>,
    markdown: &str,
    registry: &mut SvdRegistry,
    epoch: u64,
) -> Vec<ProofreadIssue> {
    if !markdown_has_reg_blocks(markdown) {
        return Vec::new();
    }
    let _ = ensure_svd_loaded_service(scope, &[], registry, epoch);
    scan_markdown_reg_proofread(markdown, registry)
        .into_iter()
        .enumerate()
        .map(|(i, f)| ProofreadIssue {
            id: format!("hw-reg-{}-{i}", f.line),
            severity: f.severity,
            category: "hw_reg".to_string(),
            line: f.line,
            title: f.title,
            detail: f.detail,
        })
        .collect()
}

pub fn scan_reg_proofread_issues_rw(
    scope: &HwScope<'_>,
    markdown: &str,
    registry: &RwLock<SvdRegistry>,
    load_lock: &Mutex<()>,
    epoch: u64,
) -> Vec<ProofreadIssue> {
    if !markdown_has_reg_blocks(markdown) {
        return Vec::new();
    }
    let _ = ensure_svd_loaded_rw(scope, &[], registry, load_lock, epoch);
    let Ok(reg) = registry.read() else {
        return Vec::new();
    };
    scan_markdown_reg_proofread(markdown, &reg)
        .into_iter()
        .enumerate()
        .map(|(i, f)| ProofreadIssue {
            id: format!("hw-reg-{}-{i}", f.line),
            severity: f.severity,
            category: "hw_reg".to_string(),
            line: f.line,
            title: f.title,
            detail: f.detail,
        })
        .collect()
}

/* ==================== Phase 3.4: Self-Contained Interactive HTML Export ==================== */

const MAX_EXPORT_INLINE_BINARY_BYTES: usize = 2 * 1024 * 1024;
const MAX_EXPORT_IMAGE_BYTES: usize = 8 * 1024 * 1024;

fn parse_standalone_markdown_image(trimmed: &str) -> Option<(&str, &str)> {
    let rest = trimmed.strip_prefix("![")?;
    let close_bracket = rest.find("](")?;
    let alt = &rest[..close_bracket];
    let after = &rest[close_bracket + 2..];
    let src = after.strip_suffix(')')?;
    if src.is_empty() || src.contains(char::is_whitespace) || src.contains(')') {
        return None;
    }
    Some((alt, src))
}

fn extract_fragment_param(raw_src: &str, key: &str) -> Option<String> {
    let (_, frag) = raw_src.split_once('#')?;
    for pair in frag.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key && !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn collect_inline_image_srcs(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i + 4 < bytes.len() {
        if bytes[i] == b'!' && bytes[i + 1] == b'[' {
            if let Some(close_b) = line[i + 2..].find("](") {
                let src_start = i + 2 + close_b + 2;
                if let Some(close_p) = line[src_start..].find(')') {
                    let raw = line[src_start..src_start + close_p].trim();
                    let target = raw.split_whitespace().next().unwrap_or("");
                    if !target.is_empty() {
                        out.push(target.to_string());
                    }
                    i = src_start + close_p + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn is_external_or_data_url(src: &str) -> bool {
    let lower = src.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
}

fn should_skip_auto_theme_variant(raw_src: &str) -> bool {
    let Some((_, frag)) = raw_src.split_once('#') else {
        return false;
    };
    frag.split('&').any(|part| {
        matches!(
            part.trim().to_ascii_lowercase().as_str(),
            "gh-dark-mode-only"
                | "gh-light-mode-only"
                | "dark-only"
                | "light-only"
                | "no-invert"
                | "original"
                | "light"
                | "invert"
                | "dark-adapt"
        )
    })
}

/// Mirror of `deriveThemeVariantCandidates` in `src/utils/themeImageNaming.ts`.
/// Returns sibling dark/light candidate relative paths in priority order.
fn derive_theme_variant_candidates(clean_path: &str) -> Vec<String> {
    let clean = clean_path.split('?').next().unwrap_or(clean_path);
    if clean.is_empty() || is_external_or_data_url(clean) {
        return Vec::new();
    }
    let Some(dot_idx) = clean.rfind('.') else {
        return Vec::new();
    };
    let ext = &clean[dot_idx..];
    let ext_lower = ext.to_ascii_lowercase();
    if !matches!(
        ext_lower.as_str(),
        ".svg" | ".png" | ".webp" | ".jpg" | ".jpeg" | ".avif" | ".gif"
    ) {
        return Vec::new();
    }
    let stem = &clean[..dot_idx];
    if stem.is_empty() || stem.ends_with('/') || stem.ends_with('\\') {
        return Vec::new();
    }
    let slash_idx = stem.rfind(['/', '\\']);
    let (dir_part, file_stem) = match slash_idx {
        Some(idx) => (&stem[..=idx], &stem[idx + 1..]),
        None => ("", stem),
    };
    let stem_lower = file_stem.to_ascii_lowercase();

    for sep in ['_', '-', '.'] {
        let light_suffix = format!("{sep}light");
        if stem_lower.ends_with(&light_suffix) && file_stem.len() > light_suffix.len() {
            let prefix = &file_stem[..file_stem.len() - light_suffix.len()];
            let mut seps = vec![sep];
            for s in ['_', '-', '.'] {
                if !seps.contains(&s) {
                    seps.push(s);
                }
            }
            return seps
                .into_iter()
                .map(|s| format!("{dir_part}{prefix}{s}dark{ext}"))
                .collect();
        }
        let dark_suffix = format!("{sep}dark");
        if stem_lower.ends_with(&dark_suffix) && file_stem.len() > dark_suffix.len() {
            let prefix = &file_stem[..file_stem.len() - dark_suffix.len()];
            let mut seps = vec![sep];
            for s in ['_', '-', '.'] {
                if !seps.contains(&s) {
                    seps.push(s);
                }
            }
            let mut out: Vec<String> = seps
                .into_iter()
                .map(|s| format!("{dir_part}{prefix}{s}light{ext}"))
                .collect();
            out.push(format!("{dir_part}{prefix}{ext}"));
            return out;
        }
    }

    vec![
        format!("{dir_part}{file_stem}_dark{ext}"),
        format!("{dir_part}{file_stem}-dark{ext}"),
        format!("{dir_part}{file_stem}.dark{ext}"),
    ]
}

pub struct ExportHtmlRequest<'a> {
    pub markdown: &'a str,
    pub title: &'a str,
    pub theme: &'a str,
    pub mermaid_svgs: BTreeMap<String, String>,
    pub output_path: &'a Path,
}

fn export_interactive_html_core<FOpen, FTake, FReg, FRegDiff>(
    scope: &HwScope<'_>,
    req: ExportHtmlRequest<'_>,
    mut open_binary: FOpen,
    mut take_binary_path: FTake,
    mut analyze_reg: FReg,
    mut analyze_reg_diff: FRegDiff,
) -> Result<ExportHtmlResult, String>
where
    FOpen: FnMut(PathBuf, u64) -> Result<String, String>,
    FTake: FnMut(&str) -> Option<PathBuf>,
    FReg: FnMut(&HwScope<'_>, &str) -> Result<RegBlockResult, String>,
    FRegDiff: FnMut(&HwScope<'_>, &str) -> Result<RegDiffResult, String>,
{
    validate_html_output_path(req.output_path)?;

    let (fm_yaml, body) = extract_frontmatter_and_body(req.markdown);
    let merged_cfg = match fm_yaml {
        Some(yaml) if !yaml.trim().is_empty() => merge_frontmatter_overrides(scope.config, yaml),
        _ => scope.config.clone(),
    };
    let peer_code = extract_peer_c_code_from_markdown(req.markdown);
    let enriched_scope = HwScope {
        ws_root: scope.ws_root,
        project_root: scope.project_root,
        config: &merged_cfg,
        allowed_roots: scope.allowed_roots,
        doc_path: scope.doc_path,
        peer_code: if peer_code.is_empty() {
            scope.peer_code
        } else {
            Some(peer_code.as_str())
        },
    };

    let hw_abi = merged_cfg
        .hardware
        .as_ref()
        .and_then(|h| h.default_abi.as_ref());
    let abi = AbiSpec {
        pointer_bits: hw_abi.map(|a| a.pointer_bits).unwrap_or(32),
        endian: hw_abi
            .map(|a| a.endian.as_str().to_string())
            .unwrap_or_else(|| "little".to_string()),
        pack: None,
    };
    let mut peer_defines = HashMap::new();
    if !peer_code.is_empty() {
        parse_defines_from_source(&peer_code, None, &mut peer_defines);
    }

    let mut hex_blocks = BTreeMap::new();
    let mut hex_diff_blocks = BTreeMap::new();
    let mut reg_blocks = BTreeMap::new();
    let mut reg_diff_blocks = BTreeMap::new();
    let mut memmap_blocks = BTreeMap::new();
    let mut calc_blocks = BTreeMap::new();
    let mut struct_layouts = BTreeMap::new();
    let mut annotations = BTreeMap::new();
    let mut inline_images = BTreeMap::new();
    let mut diagrams = BTreeMap::new();
    let mut warnings: Vec<String> = Vec::new();

    let lines: Vec<&str> = body.lines().collect();
    let mut i = 0usize;
    let mut fence_index = 0usize;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim_start();

        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let fence_ch = trimmed.chars().next().unwrap_or('`');
            let fence_len = trimmed.chars().take_while(|&c| c == fence_ch).count();
            let info = trimmed[fence_len..].trim();
            let lang = info
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            i += 1;
            let mut body_lines = Vec::new();
            while i < lines.len() {
                let l_trim = lines[i].trim_start();
                let close_len = l_trim.chars().take_while(|&c| c == fence_ch).count();
                if close_len >= fence_len && l_trim[close_len..].trim().is_empty() {
                    i += 1;
                    break;
                }
                body_lines.push(lines[i]);
                i += 1;
            }
            let code = body_lines.join("\n");
            let key = fence_index.to_string();
            fence_index += 1;

            match lang.as_str() {
                "hex" | "hexdump" => {
                    match analyze_hex_block_with_opener(
                        &enriched_scope,
                        &code,
                        None,
                        &mut open_binary,
                    ) {
                        Ok(mut res) => {
                            if let Some(handle) = res.binary_handle.take() {
                                if let Some(path) = take_binary_path(&handle) {
                                    if res.total_bytes <= MAX_EXPORT_INLINE_BINARY_BYTES as u64 {
                                        if let Ok((slice, _)) = read_bounded_slice(
                                            &path,
                                            res.file_offset,
                                            res.total_bytes as usize,
                                        ) {
                                            res.inline_bytes = Some(slice);
                                        }
                                    } else {
                                        if let Ok((slice, _)) = read_bounded_slice(
                                            &path,
                                            res.file_offset,
                                            MAX_EXTERNAL_UNPACK_BYTES,
                                        ) {
                                            res.total_bytes = slice.len() as u64;
                                            res.inline_bytes = Some(slice);
                                        }
                                        let msg = "外部二进制超过 2 MiB，导出的离线 HTML 仅内联前 256 KiB 预览"
                                            .to_string();
                                        res.warnings.push(msg.clone());
                                        warnings.push(msg);
                                    }
                                }
                            }
                            if let Ok(val) = serde_json::to_value(res) {
                                hex_blocks.insert(key, val);
                            }
                        }
                        Err(err) => warnings.push(format!("hex 块 #{key} 冻结失败：{err}")),
                    }
                }
                "hexdiff" => match analyze_hex_diff_service(&enriched_scope, &code) {
                    Ok(res) => {
                        if let Ok(val) = serde_json::to_value(res) {
                            hex_diff_blocks.insert(key, val);
                        }
                    }
                    Err(err) => warnings.push(format!("hexdiff 块 #{key} 冻结失败：{err}")),
                },
                "reg" | "register" => match analyze_reg(&enriched_scope, &code) {
                    Ok(res) => {
                        if let Ok(val) = serde_json::to_value(res) {
                            reg_blocks.insert(key, val);
                        }
                    }
                    Err(err) => warnings.push(format!("reg 块 #{key} 冻结失败：{err}")),
                },
                "regdiff" => match analyze_reg_diff(&enriched_scope, &code) {
                    Ok(res) => {
                        if let Ok(val) = serde_json::to_value(res) {
                            reg_diff_blocks.insert(key, val);
                        }
                    }
                    Err(err) => warnings.push(format!("regdiff 块 #{key} 冻结失败：{err}")),
                },
                "memmap" => {
                    let res = analyze_memmap_block(&code);
                    if let Ok(val) = serde_json::to_value(res) {
                        memmap_blocks.insert(key, val);
                    }
                }
                "calc" => {
                    let res = analyze_calc_block(&code, None);
                    if let Ok(val) = serde_json::to_value(res) {
                        calc_blocks.insert(key, val);
                    }
                }
                "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" => {
                    let layouts = compute_struct_layouts(&code, &abi, &peer_defines);
                    if !layouts.is_empty() {
                        if let Ok(val) = serde_json::to_value(layouts) {
                            struct_layouts.insert(key, val);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }

        // Standalone sidecar annotation / diagram embed
        if let Some((_alt, raw_src)) = parse_standalone_markdown_image(trimmed) {
            if let Some(ann_file) = extract_fragment_param(raw_src, "emde-ann") {
                if let Some(ws_root) = enriched_scope.ws_root {
                    match load_annotation_sidecar(ws_root, enriched_scope.doc_path, raw_src, &ann_file)
                    {
                        Ok(loaded) => {
                            let img_path = Path::new(&loaded.base_image_abs_path);
                            match std::fs::metadata(img_path) {
                                Ok(meta) if meta.len() <= MAX_EXPORT_IMAGE_BYTES as u64 => {
                                    match std::fs::read(img_path) {
                                        Ok(bytes) => {
                                            let data_url = encode_image_data_url(img_path, &bytes);
                                            annotations.insert(
                                                ann_file,
                                                FrozenAnnotationPayload {
                                                    doc: loaded.doc,
                                                    base_image_data_url: data_url,
                                                },
                                            );
                                        }
                                        Err(e) => warnings.push(format!(
                                            "读取标注底图失败（{ann_file}）：{e}"
                                        )),
                                    }
                                }
                                Ok(_) => warnings.push(format!(
                                    "标注底图超过 8 MiB，跳过内联：{ann_file}"
                                )),
                                Err(e) => warnings.push(format!(
                                    "标注底图不可读（{ann_file}）：{e}"
                                )),
                            }
                        }
                        Err(e) => warnings.push(format!("加载标注 sidecar 失败（{ann_file}）：{e}")),
                    }
                }
                i += 1;
                continue;
            }
            if let Some(emde_file) = extract_fragment_param(raw_src, "emde") {
                if let Some(ws_root) = enriched_scope.ws_root {
                    match read_diagram_source(ws_root, enriched_scope.doc_path, raw_src, &emde_file)
                    {
                        Ok(html_src) => {
                            diagrams.insert(emde_file, html_src);
                        }
                        Err(e) => {
                            warnings.push(format!("加载交互图表失败（{emde_file}）：{e}"));
                        }
                    }
                }
                i += 1;
                continue;
            }
        }

        // Inline local images in prose (skip `.pdf` slices so full multi-MB PDFs are never embedded as broken `<img>` data URLs)
        for raw_src in collect_inline_image_srcs(line) {
            if is_external_or_data_url(&raw_src)
                || raw_src.contains("#emde=")
                || raw_src.contains("#emde-ann=")
            {
                continue;
            }
            let clean_no_hash = raw_src.split('#').next().unwrap_or(&raw_src);
            let clean = clean_no_hash.split('?').next().unwrap_or(clean_no_hash);
            if clean.to_ascii_lowercase().ends_with(".pdf") {
                warnings.push(format!("PDF 切片暂不支持离线内联，将保留路径引用：{clean}"));
                continue;
            }
            if !inline_images.contains_key(clean) {
                if let Ok(resolved) = resolve_scoped_file(&enriched_scope, clean) {
                    if let Ok(meta) = std::fs::metadata(&resolved) {
                        if meta.len() <= MAX_EXPORT_IMAGE_BYTES as u64 {
                            if let Ok(bytes) = std::fs::read(&resolved) {
                                let data_url = encode_image_data_url(&resolved, &bytes);
                                inline_images.insert(clean.to_string(), data_url.clone());
                                if clean != raw_src {
                                    inline_images.insert(raw_src.clone(), data_url);
                                }
                            }
                        } else {
                            warnings.push(format!("图片超过 8 MiB，未内联：{clean}"));
                        }
                    }
                }
            } else if clean != raw_src && !inline_images.contains_key(&raw_src) {
                if let Some(existing) = inline_images.get(clean).cloned() {
                    inline_images.insert(raw_src.clone(), existing);
                }
            }

            if !should_skip_auto_theme_variant(&raw_src) {
                for cand in derive_theme_variant_candidates(clean) {
                    if inline_images.contains_key(&cand) {
                        break;
                    }
                    if let Ok(resolved) = resolve_scoped_file(&enriched_scope, &cand) {
                        if let Ok(meta) = std::fs::metadata(&resolved) {
                            if meta.len() <= MAX_EXPORT_IMAGE_BYTES as u64 {
                                if let Ok(bytes) = std::fs::read(&resolved) {
                                    let data_url = encode_image_data_url(&resolved, &bytes);
                                    inline_images.insert(cand, data_url);
                                    break;
                                }
                            } else {
                                warnings.push(format!("主题配对图片超过 8 MiB，未内联：{cand}"));
                                break;
                            }
                        }
                    }
                }
            }
        }

        i += 1;
    }

    let payload = FrozenExportPayload {
        title: req.title.to_string(),
        markdown: req.markdown.to_string(),
        theme: req.theme.to_string(),
        exported_at: now_exported_timestamp(),
        hex_blocks,
        hex_diff_blocks,
        reg_blocks,
        reg_diff_blocks,
        memmap_blocks,
        calc_blocks,
        struct_layouts,
        annotations,
        inline_images,
        diagrams,
        mermaid_svgs: req.mermaid_svgs,
        warnings: warnings.clone(),
    };

    let html = build_self_contained_html(&payload);
    atomic_write(req.output_path, html.as_bytes())
        .map_err(|e| format!("写入导出 HTML 失败：{e}"))?;

    Ok(ExportHtmlResult {
        output_path: normalize_slashes(req.output_path),
        bytes_written: html.len(),
        warnings,
    })
}

/// Lock-free-I/O wrapper for [`export_interactive_html_core`] used by Tauri production commands:
/// never holds `binary_buffers` or `svd_registry` locks across image reads, HTML assembly, or disk writes.
pub fn export_interactive_html_rw(
    scope: &HwScope<'_>,
    req: ExportHtmlRequest<'_>,
    binary_store: &Mutex<BinaryBufferStore>,
    svd_registry: &RwLock<SvdRegistry>,
    svd_load_lock: &Mutex<()>,
    epoch: u64,
) -> Result<ExportHtmlResult, String> {
    export_interactive_html_core(
        scope,
        req,
        |path, full_size| {
            let mut store = binary_store.lock().map_err(|e| e.to_string())?;
            Ok(store.open(path, full_size))
        },
        |handle| {
            binary_store.lock().ok().and_then(|mut s| {
                let p = s.get(handle).map(|(p, _)| p);
                let _ = s.close(handle);
                p
            })
        },
        |sc, code| {
            analyze_reg_block_rw(sc, code, svd_registry, svd_load_lock, epoch).map(|(r, _)| r)
        },
        |sc, code| {
            analyze_reg_diff_rw(sc, code, svd_registry, svd_load_lock, epoch).map(|(r, _)| r)
        },
    )
}

/// Freeze a Markdown document and all Rust-computed engineering blocks into a strictly offline
/// single-file `.html` artifact (used by single-threaded E2E bridge).
pub fn export_interactive_html_service(
    scope: &HwScope<'_>,
    req: ExportHtmlRequest<'_>,
    binary_store: &mut BinaryBufferStore,
    svd_registry: &mut SvdRegistry,
    epoch: u64,
) -> Result<ExportHtmlResult, String> {
    let store_cell = std::cell::RefCell::new(binary_store);
    let svd_cell = std::cell::RefCell::new(svd_registry);
    export_interactive_html_core(
        scope,
        req,
        |path, full_size| Ok(store_cell.borrow_mut().open(path, full_size)),
        |handle| {
            let mut s = store_cell.borrow_mut();
            let p = s.get(handle).map(|(p, _)| p);
            let _ = s.close(handle);
            p
        },
        |sc, code| analyze_reg_block_service(sc, code, *svd_cell.borrow_mut(), epoch),
        |sc, code| analyze_reg_diff_service(sc, code, *svd_cell.borrow_mut(), epoch),
    )
}

#[cfg(test)]
mod theme_image_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn derives_theme_variant_candidates_for_all_suffix_conventions() {
        assert_eq!(
            derive_theme_variant_candidates("assets/arch.svg"),
            vec![
                "assets/arch_dark.svg",
                "assets/arch-dark.svg",
                "assets/arch.dark.svg",
            ]
        );
        assert_eq!(
            derive_theme_variant_candidates("../img/bus-light.png"),
            vec![
                "../img/bus-dark.png",
                "../img/bus_dark.png",
                "../img/bus.dark.png",
            ]
        );
        assert_eq!(
            derive_theme_variant_candidates("img/bus.dark.SVG"),
            vec![
                "img/bus.light.SVG",
                "img/bus_light.SVG",
                "img/bus-light.SVG",
                "img/bus.SVG",
            ]
        );
        assert!(derive_theme_variant_candidates("docs/manual.pdf").is_empty());
        assert!(derive_theme_variant_candidates("https://example.com/a.svg").is_empty());

        assert!(!should_skip_auto_theme_variant("assets/arch.svg"));
        assert!(should_skip_auto_theme_variant("assets/arch.svg#gh-light-mode-only"));
        assert!(should_skip_auto_theme_variant("assets/arch.svg#gh-dark-mode-only"));
        assert!(should_skip_auto_theme_variant("assets/arch.svg#dark-only"));
        assert!(should_skip_auto_theme_variant("assets/arch.svg#no-invert"));
    }

    #[test]
    fn export_html_inlines_sibling_dark_companion_and_gh_mode_images() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let ws = std::env::temp_dir().join(format!("emde_theme_img_export_{nonce}"));
        let assets = ws.join("assets");
        let docs = ws.join("docs");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::create_dir_all(&docs).unwrap();

        std::fs::write(
            assets.join("arch.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg"><text>LIGHT_ARCH</text></svg>"##,
        )
        .unwrap();
        std::fs::write(
            assets.join("arch_dark.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg"><text>DARK_ARCH</text></svg>"##,
        )
        .unwrap();
        std::fs::write(
            assets.join("gh_light.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg"><text>GH_LIGHT</text></svg>"##,
        )
        .unwrap();
        std::fs::write(
            assets.join("gh_dark.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg"><text>GH_DARK</text></svg>"##,
        )
        .unwrap();

        let md = [
            "# Dual-Theme Export",
            "",
            "![Auto](../assets/arch.svg)",
            "",
            "![Explicit Light](../assets/gh_light.svg#gh-light-mode-only)",
            "",
            "![Explicit Dark](../assets/gh_dark.svg#gh-dark-mode-only)",
            "",
        ]
        .join("\n");

        let out_path = ws.join("out.html");
        let cfg = WorkspaceConfig::default();
        let allowed = vec![ws.clone()];
        let scope = HwScope {
            ws_root: Some(&ws),
            project_root: None,
            config: &cfg,
            allowed_roots: &allowed,
            doc_path: Some("docs/guide.md"),
            peer_code: None,
        };
        let mut store = BinaryBufferStore::default();
        let mut svd = SvdRegistry::default();
        let res = export_interactive_html_service(
            &scope,
            ExportHtmlRequest {
                markdown: &md,
                title: "Dual-Theme Export",
                theme: "light",
                mermaid_svgs: BTreeMap::new(),
                output_path: &out_path,
            },
            &mut store,
            &mut svd,
            1,
        )
        .expect("export should succeed");

        assert!(res.bytes_written > 1000);
        let html = std::fs::read_to_string(&out_path).unwrap();
        let inline_idx = html.find("\"inlineImages\":").expect("inlineImages JSON section");
        let inline_section = &html[inline_idx..];
        assert!(inline_section.contains("\"../assets/arch.svg\":\"data:image/svg+xml;base64,"));
        assert!(inline_section.contains("\"../assets/arch_dark.svg\":\"data:image/svg+xml;base64,"));
        assert!(inline_section.contains("\"../assets/gh_light.svg#gh-light-mode-only\":\"data:image/svg+xml;base64,"));
        assert!(inline_section.contains("\"../assets/gh_dark.svg#gh-dark-mode-only\":\"data:image/svg+xml;base64,"));

        let _ = std::fs::remove_dir_all(&ws);
    }
}
