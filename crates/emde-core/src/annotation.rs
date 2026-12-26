//! Layered image annotation sidecar protocol (`.emde.ann.json` + `.annotated.png`).
//!
//! Principle: base image is strictly immutable; annotations live in `0..1000` normalized
//! coordinates inside `.emde/annotations/<name>.emde.ann.json`, while `.annotated.png`
//! provides a flattened static fallback for external Markdown tools (GitHub / Typora).

use crate::fs::{atomic_write, canonical_normalized, relative_posix_path, resolve_within_workspace};
use crate::proofread::ProofreadIssue;
use crate::workspace::{ensure_emde_layout, normalize_slashes};
use crate::{EmdeError, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::UNIX_EPOCH;

fn default_schema_version() -> String {
    "1.0".to_string()
}

fn default_ann_color() -> String {
    "#e5484d".to_string()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AnnotationKind {
    Box,
    Arrow,
    Highlight,
    Callout,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationLinks {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub net: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationItem {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: AnnotationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rect: Option<[f64; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u32>,
    #[serde(default = "default_ann_color")]
    pub color: String,
    #[serde(default)]
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<AnnotationLinks>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationDocument {
    #[serde(default = "default_schema_version")]
    pub schema_version: String,
    pub base_image: String,
    #[serde(default)]
    pub base_hash: String,
    #[serde(default)]
    pub annotations: Vec<AnnotationItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoadedAnnotationSidecar {
    pub ann_abs_path: String,
    pub ann_rel_path: String,
    pub png_rel_path: String,
    pub base_image_abs_path: String,
    pub base_image_rel_path: String,
    pub base_hash_drifted: bool,
    pub current_base_hash: Option<String>,
    pub doc: AnnotationDocument,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CreatedAnnotationSidecar {
    pub ann_file_name: String,
    pub png_rel_to_doc: String,
    pub markdown_src: String,
    pub loaded: LoadedAnnotationSidecar,
}

const FALLBACK_PNG_BYTES: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

fn clamp_coord(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    (v.clamp(0.0, 1000.0) * 10.0).round() / 10.0
}

fn sanitize_doc(doc: &mut AnnotationDocument) {
    if doc.schema_version.trim().is_empty() {
        doc.schema_version = default_schema_version();
    }
    for item in &mut doc.annotations {
        if let Some(ref mut r) = item.rect {
            let x1 = clamp_coord(r[0]);
            let y1 = clamp_coord(r[1]);
            let x2 = clamp_coord(r[2]);
            let y2 = clamp_coord(r[3]);
            *r = [x1.min(x2), y1.min(y2), x1.max(x2), y1.max(y2)];
        }
        if let Some(ref mut f) = item.from {
            *f = [clamp_coord(f[0]), clamp_coord(f[1])];
        }
        if let Some(ref mut t) = item.to {
            *t = [clamp_coord(t[0]), clamp_coord(t[1])];
        }
        if let Some(ref mut p) = item.point {
            *p = [clamp_coord(p[0]), clamp_coord(p[1])];
        }
        if item.color.trim().is_empty() {
            item.color = default_ann_color();
        }
    }
}

type FileHashCacheKey = (PathBuf, u128, u64);

fn file_hash_cache() -> &'static RwLock<HashMap<FileHashCacheKey, String>> {
    static CACHE: OnceLock<RwLock<HashMap<FileHashCacheKey, String>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn compute_file_sha256_8(path: &Path) -> Result<String> {
    let canon = canonical_normalized(path);
    let stamp = fs::metadata(&canon).ok().map(|m| {
        let mtime = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        (mtime, m.len())
    });
    if let Some((mtime, size)) = stamp {
        let key = (canon.clone(), mtime, size);
        if let Ok(guard) = file_hash_cache().read() {
            if let Some(hit) = guard.get(&key) {
                return Ok(hit.clone());
            }
        }
    }
    let bytes = fs::read(&canon)?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = format!("{:x}", hasher.finalize())[..8].to_string();
    if let Some((mtime, size)) = stamp {
        if let Ok(mut guard) = file_hash_cache().write() {
            if guard.len() >= 256 {
                // Evict oldest ~25% entries without full cache cliff-clear
                let drop_n = guard.len() / 4;
                let victims: Vec<FileHashCacheKey> = guard.keys().take(drop_n).cloned().collect();
                for v in victims {
                    guard.remove(&v);
                }
            }
            guard.insert((canon, mtime, size), digest.clone());
        }
    }
    Ok(digest)
}

fn sanitize_slug(raw: &str) -> String {
    let mut slug = String::new();
    let mut last_sep = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_sep = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace()) && !last_sep && !slug.is_empty() {
            slug.push('_');
            last_sep = true;
        }
    }
    let trimmed = slug.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "annotated".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn resolve_doc_dir(workspace_root: &Path, current_doc_path: Option<&str>) -> Result<PathBuf> {
    match current_doc_path {
        Some(doc) if !doc.trim().is_empty() => {
            let resolved = resolve_within_workspace(workspace_root, doc)?;
            Ok(resolved
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| workspace_root.to_path_buf()))
        }
        _ => Ok(workspace_root.to_path_buf()),
    }
}

fn resolve_ann_and_png_paths(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    img_src: &str,
    ann_param: &str,
) -> Result<(PathBuf, PathBuf)> {
    let doc_dir = resolve_doc_dir(workspace_root, current_doc_path)?;
    let clean_png_src = img_src.split('#').next().unwrap_or(img_src).trim();
    let png_rel = doc_dir.join(clean_png_src);
    let png_abs = resolve_within_workspace(
        workspace_root,
        &relative_posix_path(workspace_root, &png_rel),
    )
    .or_else(|_| resolve_within_workspace(workspace_root, clean_png_src))?;

    let ann_clean = ann_param.trim();
    let sibling_ann = png_abs
        .parent()
        .unwrap_or(workspace_root)
        .join(ann_clean);
    let sibling_rel = relative_posix_path(workspace_root, &sibling_ann);
    if let Ok(resolved) = resolve_within_workspace(workspace_root, &sibling_rel) {
        if resolved.is_file() {
            return Ok((resolved, png_abs));
        }
    }

    let default_ann = workspace_root
        .join(".emde")
        .join("annotations")
        .join(ann_clean);
    let default_rel = relative_posix_path(workspace_root, &default_ann);
    let ann_abs = resolve_within_workspace(workspace_root, &default_rel)
        .or_else(|_| resolve_within_workspace(workspace_root, &sibling_rel))?;

    Ok((ann_abs, png_abs))
}

/// Load a `.emde.ann.json` sidecar referenced by `#emde-ann=<file>`, verifying its base image hash.
pub fn load_annotation_sidecar(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    img_src: &str,
    ann_param: &str,
) -> Result<LoadedAnnotationSidecar> {
    let (ann_abs, png_abs) =
        resolve_ann_and_png_paths(workspace_root, current_doc_path, img_src, ann_param)?;
    if !ann_abs.is_file() {
        return Err(EmdeError::InvalidPath(format!(
            "标注文件不存在：{}",
            relative_posix_path(workspace_root, &ann_abs)
        )));
    }
    let raw = crate::fs::read_text_auto_encoding(&ann_abs)?;
    let doc: AnnotationDocument = serde_json::from_str(&raw)?;

    let ann_dir = ann_abs.parent().unwrap_or(workspace_root);
    let base_candidate = ann_dir.join(&doc.base_image);
    let base_rel_attempt = relative_posix_path(workspace_root, &base_candidate);
    let base_abs = resolve_within_workspace(workspace_root, &base_rel_attempt)
        .or_else(|_| resolve_within_workspace(workspace_root, &doc.base_image))?;

    let (current_base_hash, base_hash_drifted) = if base_abs.is_file() {
        let cur = compute_file_sha256_8(&base_abs).ok();
        let drifted = match (&cur, doc.base_hash.trim()) {
            (Some(c), stored) if !stored.is_empty() => !c.eq_ignore_ascii_case(stored),
            _ => false,
        };
        (cur, drifted)
    } else {
        (None, true)
    };

    Ok(LoadedAnnotationSidecar {
        ann_abs_path: normalize_slashes(&ann_abs),
        ann_rel_path: relative_posix_path(workspace_root, &ann_abs),
        png_rel_path: relative_posix_path(workspace_root, &png_abs),
        base_image_abs_path: normalize_slashes(&base_abs),
        base_image_rel_path: relative_posix_path(workspace_root, &base_abs),
        base_hash_drifted,
        current_base_hash,
        doc,
    })
}

/// Initialize a new `.emde/annotations/<stem>.emde.ann.json` + `.annotated.png` for a plain image
/// while keeping the original base image strictly immutable.
pub fn create_annotation_for_image(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    raw_image_src: &str,
    alt_text: &str,
) -> Result<CreatedAnnotationSidecar> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let ann_dir = emde_dir.join("annotations");
    let doc_dir = resolve_doc_dir(workspace_root, current_doc_path)?;

    let clean_src = raw_image_src.split('#').next().unwrap_or(raw_image_src).trim();
    let cand = doc_dir.join(clean_src);
    let base_abs = resolve_within_workspace(
        workspace_root,
        &relative_posix_path(workspace_root, &cand),
    )
    .or_else(|_| resolve_within_workspace(workspace_root, clean_src))?;
    if !base_abs.is_file() {
        return Err(EmdeError::InvalidPath(format!("底图文件不存在：{clean_src}")));
    }

    let base_hash = compute_file_sha256_8(&base_abs)?;
    let stem_hint = base_abs
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(alt_text);
    let slug = sanitize_slug(stem_hint);
    let stem = format!("{slug}_{}", &base_hash[..6]);
    let ann_file_name = format!("{stem}.emde.ann.json");
    let png_file_name = format!("{stem}.annotated.png");

    let ann_abs = ann_dir.join(&ann_file_name);
    let png_abs = ann_dir.join(&png_file_name);

    let base_rel_from_ann = relative_posix_path(&ann_dir, &base_abs);
    let doc = AnnotationDocument {
        schema_version: default_schema_version(),
        base_image: base_rel_from_ann,
        base_hash: base_hash.clone(),
        annotations: Vec::new(),
    };
    let json_text = serde_json::to_string_pretty(&doc)?;
    atomic_write(&ann_abs, format!("{json_text}\n").as_bytes())?;

    // Write initial static fallback PNG (copy if base is PNG, otherwise minimal placeholder until Canvas composites)
    let is_png = base_abs
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("png"));
    if is_png {
        let bytes = fs::read(&base_abs)?;
        atomic_write(&png_abs, &bytes)?;
    } else if !png_abs.exists() {
        atomic_write(&png_abs, FALLBACK_PNG_BYTES)?;
    }

    let png_rel_to_doc = relative_posix_path(&doc_dir, &png_abs);
    let markdown_src = format!("{png_rel_to_doc}#emde-ann={ann_file_name}");
    let loaded = load_annotation_sidecar(workspace_root, current_doc_path, &png_rel_to_doc, &ann_file_name)?;

    Ok(CreatedAnnotationSidecar {
        ann_file_name,
        png_rel_to_doc,
        markdown_src,
        loaded,
    })
}

/// Atomically persist `.emde.ann.json` and the Canvas-composited high-DPI `.annotated.png`.
pub fn save_annotation_sidecar(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    img_src: &str,
    ann_param: &str,
    mut doc: AnnotationDocument,
    png_base64: Option<&str>,
) -> Result<LoadedAnnotationSidecar> {
    let _ = ensure_emde_layout(workspace_root)?;
    let (ann_abs, png_abs) =
        resolve_ann_and_png_paths(workspace_root, current_doc_path, img_src, ann_param)?;

    sanitize_doc(&mut doc);

    // Refresh baseHash against current base image if empty or requested
    let ann_dir = ann_abs.parent().unwrap_or(workspace_root);
    let base_cand = ann_dir.join(&doc.base_image);
    if let Ok(base_abs) = resolve_within_workspace(
        workspace_root,
        &relative_posix_path(workspace_root, &base_cand),
    ) {
        if base_abs.is_file() && doc.base_hash.trim().is_empty() {
            if let Ok(h) = compute_file_sha256_8(&base_abs) {
                doc.base_hash = h;
            }
        }
    }

    let json_text = serde_json::to_string_pretty(&doc)?;
    atomic_write(&ann_abs, format!("{json_text}\n").as_bytes())?;

    if let Some(data) = png_base64.filter(|s| !s.trim().is_empty()) {
        let stripped = data
            .trim()
            .strip_prefix("data:image/png;base64,")
            .unwrap_or(data.trim());
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(stripped)
            .map_err(|e| EmdeError::InvalidPath(format!("无效的合成 PNG 数据：{e}")))?;
        atomic_write(&png_abs, &png_bytes)?;
    }

    load_annotation_sidecar(workspace_root, current_doc_path, img_src, ann_param)
}

/// Scan Markdown `#emde-ann=` image references for missing sidecars, missing base images, or `baseHash` drift.
pub fn scan_markdown_annotation_proofread(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    markdown: &str,
) -> Vec<ProofreadIssue> {
    if !markdown.contains("emde-ann=") {
        return Vec::new();
    }
    static IMG_RE: OnceLock<regex::Regex> = OnceLock::new();
    let img_re = IMG_RE.get_or_init(|| {
        regex::Regex::new(r"!\[[^\]]*\]\(([^)\s]+)\)").expect("valid markdown image regex")
    });
    let mut issues = Vec::new();
    let ws_canon = canonical_normalized(workspace_root);

    for (line_idx, line) in markdown.lines().enumerate() {
        for cap in img_re.captures_iter(line) {
            let Some(raw_src) = cap.get(1).map(|m| m.as_str()) else {
                continue;
            };
            let Some((base_png, frag)) = raw_src.split_once('#') else {
                continue;
            };
            let Some(ann_param) = frag.split('&').find_map(|kv| kv.strip_prefix("emde-ann=")) else {
                continue;
            };
            let line_no = line_idx + 1;
            match load_annotation_sidecar(&ws_canon, current_doc_path, base_png, ann_param) {
                Ok(loaded) => {
                    if loaded.current_base_hash.is_none() {
                        issues.push(ProofreadIssue {
                            id: format!("hw-ann-missing-base-{line_no}"),
                            severity: "error".to_string(),
                            category: "hw_annotation".to_string(),
                            line: line_no,
                            title: format!("标注底图缺失：{}", loaded.doc.base_image),
                            detail: format!("标注侧车 {} 引用的原始底图不存在。", loaded.ann_rel_path),
                        });
                    } else if loaded.base_hash_drifted {
                        issues.push(ProofreadIssue {
                            id: format!("hw-ann-drift-{line_no}"),
                            severity: "warning".to_string(),
                            category: "hw_annotation".to_string(),
                            line: line_no,
                            title: format!("标注底图已变更（baseHash 漂移）：{ann_param}"),
                            detail: format!(
                                "原始底图 {} 哈希已由 {} 变为 {}，建议打开标注工作台核对坐标并重新合成静态图。",
                                loaded.doc.base_image,
                                loaded.doc.base_hash,
                                loaded.current_base_hash.as_deref().unwrap_or("?")
                            ),
                        });
                    }
                }
                Err(err) => {
                    issues.push(ProofreadIssue {
                        id: format!("hw-ann-missing-{line_no}"),
                        severity: "warning".to_string(),
                        category: "hw_annotation".to_string(),
                        line: line_no,
                        title: format!("标注侧车文件异常：{ann_param}"),
                        detail: err.to_string(),
                    });
                }
            }
        }
    }

    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn creates_saves_and_detects_base_hash_drift() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        fs::create_dir_all(ws.join("docs/assets")).unwrap();
        let img = ws.join("docs/assets/board.png");
        fs::write(&img, FALLBACK_PNG_BYTES).unwrap();

        let created = create_annotation_for_image(
            ws,
            Some("docs/design.md"),
            "./assets/board.png",
            "Board",
        )
        .unwrap();
        assert!(created.markdown_src.contains("#emde-ann="));
        assert!(!created.loaded.base_hash_drifted);

        let mut doc = created.loaded.doc.clone();
        doc.annotations.push(AnnotationItem {
            id: "a1".into(),
            kind: AnnotationKind::Box,
            rect: Some([120.0, 200.0, 480.0, 520.0]),
            from: None,
            to: None,
            point: None,
            number: None,
            color: "#e5484d".into(),
            label: "VDDA 滤波".into(),
            note: Some("磁珠隔离".into()),
            links: Some(AnnotationLinks {
                symbol: Some("MX_ADC1_Init".into()),
                reg: Some("ADC1->CR2".into()),
                net: None,
            }),
        });
        let saved = save_annotation_sidecar(
            ws,
            Some("docs/design.md"),
            &created.png_rel_to_doc,
            &created.ann_file_name,
            doc,
            None,
        )
        .unwrap();
        assert_eq!(saved.doc.annotations.len(), 1);

        // Mutate base image -> proofread detects baseHash drift!
        fs::write(&img, b"modified-image-bytes").unwrap();
        let md = format!("![Board]({})\n", created.markdown_src);
        let issues = scan_markdown_annotation_proofread(ws, Some("docs/design.md"), &md);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].category, "hw_annotation");
        assert!(issues[0].title.contains("baseHash"));
    }
}
