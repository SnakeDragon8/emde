use crate::anchor::check_document_anchors_with_hooks;
use crate::fs::{canonical_normalized, resolve_within_roots, resolve_within_workspace};
use crate::workspace::WorkspaceConfig;
use crate::Result;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProofreadIssue {
    pub id: String,
    pub severity: String, // "warning" | "error" | "info"
    pub category: String, // "broken_link" | "large_html" | "source_anchor" | "source_drift"
    pub line: usize,
    pub title: String,
    pub detail: String,
}

/// Phase 2 full proofread scanner: combines Phase 1 checks (broken links, large HTML)
/// with live Tree-sitter / region / line source anchor drift verification.
pub fn scan_markdown_proofread_with_anchors<F>(
    workspace_root: &Path,
    config: &WorkspaceConfig,
    current_doc_path: Option<&str>,
    markdown: &str,
    symbol_extractor: F,
) -> Result<Vec<ProofreadIssue>>
where
    F: Fn(&str, &str, &str) -> Option<(usize, usize, String)>,
{
    scan_markdown_proofread_with_cached_anchors(
        workspace_root,
        config,
        current_doc_path,
        markdown,
        |path| crate::fs::read_text_auto_encoding(path).ok().map(std::sync::Arc::new),
        |_path, lang, src, sym| symbol_extractor(lang, src, sym),
    )
}

/// Cache-aware variant of [`scan_markdown_proofread_with_anchors`] allowing shared `FILE_CACHE`
/// reads and AST-indexed symbol lookups without re-parsing source files per anchor.
pub fn scan_markdown_proofread_with_cached_anchors<R, F>(
    workspace_root: &Path,
    config: &WorkspaceConfig,
    current_doc_path: Option<&str>,
    markdown: &str,
    file_reader: R,
    symbol_extractor: F,
) -> Result<Vec<ProofreadIssue>>
where
    R: Fn(&Path) -> Option<std::sync::Arc<String>>,
    F: Fn(&Path, &str, &str, &str) -> Option<(usize, usize, String)>,
{
    let mut issues = scan_markdown_proofread_inner(workspace_root, current_doc_path, markdown, false)?;
    let anchors = check_document_anchors_with_hooks(
        workspace_root,
        config,
        current_doc_path,
        markdown,
        file_reader,
        symbol_extractor,
    );

    for a in anchors {
        match a.status.as_str() {
            "missing_file" => issues.push(ProofreadIssue {
                id: format!("src-missing-{}", a.anchor_line),
                severity: "warning".to_string(),
                category: "source_anchor".to_string(),
                line: a.anchor_line,
                title: format!("源码锚点文件不存在：{}", a.src),
                detail: "请检查 workspace.json 中的 projectRoot 或源码相对路径。".to_string(),
            }),
            "missing_anchor" => issues.push(ProofreadIssue {
                id: format!("anchor-missing-{}", a.anchor_line),
                severity: "warning".to_string(),
                category: "source_anchor".to_string(),
                line: a.anchor_line,
                title: format!("未在 {} 中找到锚点 {}", a.src, a.locator_label),
                detail: "符号或 region 可能已被重命名或删除。".to_string(),
            }),
            "drifted" => {
                let stats = a
                    .diff
                    .as_ref()
                    .map(|d| format!("+{} / -{} 行", d.added, d.removed))
                    .unwrap_or_default();
                issues.push(ProofreadIssue {
                    id: format!("src-drift-{}", a.anchor_line),
                    severity: "warning".to_string(),
                    category: "source_drift".to_string(),
                    line: a.anchor_line,
                    title: format!("源码已漂移：{} ({stats})", a.locator_label),
                    detail: format!("{} 磁盘源码与文档快照不一致，可点击代码块顶栏一键对比并同步。", a.src),
                });
            }
            _ => {}
        }
    }

    issues.extend(crate::annotation::scan_markdown_annotation_proofread(
        workspace_root,
        current_doc_path,
        markdown,
    ));
    issues.sort_by_key(|i| i.line);
    Ok(issues)
}

/// Scan a Markdown document in Engineering Proofread mode for Phase 1 checks:
/// - Broken local image/file links
/// - Unextracted large HTML/SVG blocks (> 80 lines)
/// - `<!-- emde:src="..." -->` source anchor target existence
pub fn scan_markdown_proofread(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    markdown: &str,
) -> Result<Vec<ProofreadIssue>> {
    scan_markdown_proofread_inner(workspace_root, current_doc_path, markdown, true)
}

fn proofread_link_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#).unwrap())
}

fn proofread_src_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"<!--\s*emde:src="([^"]+)"[^>]*-->"#).unwrap())
}

fn proofread_fence_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\s*)(`{3,}|~{3,})(.*)$").unwrap())
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn scan_markdown_proofread_inner(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    markdown: &str,
    check_raw_anchor_existence: bool,
) -> Result<Vec<ProofreadIssue>> {
    let mut issues = Vec::new();
    let ws_canon = canonical_normalized(workspace_root);
    let doc_dir = match current_doc_path {
        Some(doc) => resolve_within_workspace(workspace_root, doc)
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| ws_canon.clone()),
        None => ws_canon.clone(),
    };

    let link_re = proofread_link_re();
    let src_re = proofread_src_re();
    let fence_re = proofread_fence_re();
    let mut exists_cache: HashMap<PathBuf, bool> = HashMap::new();

    let mut in_fence: Option<(char, usize, String, usize)> = None; // (char, len, lang, start_line)

    for (idx, line) in markdown.lines().enumerate() {
        let line_no = idx + 1;

        if let Some((f_char, f_len, ref lang, start_line)) = in_fence {
            let trimmed = line.trim();
            if trimmed.len() >= f_len && trimmed.bytes().all(|b| b == f_char as u8) {
                let block_lines = line_no.saturating_sub(start_line + 1);
                if (lang == "html" || lang == "svg") && block_lines > 80 {
                    issues.push(ProofreadIssue {
                        id: format!("large-html-{start_line}"),
                        severity: "info".to_string(),
                        category: "large_html".to_string(),
                        line: start_line,
                        title: format!("内联 {lang} 块超过 80 行（{block_lines} 行）"),
                        detail: "建议抽离至 .emde/diagrams/ 侧车文件以保持 Markdown 文档整洁。"
                            .to_string(),
                    });
                }
                in_fence = None;
            }
            continue;
        }

        let trimmed_start = line.trim_start();
        if (trimmed_start.starts_with("```") || trimmed_start.starts_with("~~~"))
            && fence_re.is_match(line)
        {
            if let Some(caps) = fence_re.captures(line) {
                let fence_str = caps.get(2).unwrap().as_str();
                let info = caps.get(3).unwrap().as_str().trim();
                let lang = info
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let f_char = fence_str.chars().next().unwrap();
                in_fence = Some((f_char, fence_str.len(), lang, line_no));
                continue;
            }
        }

        // Check emde:src anchors (only in standalone Phase 1 fallback mode)
        if check_raw_anchor_existence && line.contains("emde:src=") {
            if let Some(caps) = src_re.captures(line) {
                let src_path = caps.get(1).unwrap().as_str();
                let candidate_ws = workspace_root.join(src_path);
                let candidate_doc = doc_dir.join(src_path);
                let ws_ok = *exists_cache
                    .entry(candidate_ws.clone())
                    .or_insert_with(|| candidate_ws.exists());
                let doc_ok = if ws_ok {
                    true
                } else {
                    *exists_cache
                        .entry(candidate_doc.clone())
                        .or_insert_with(|| candidate_doc.exists())
                };
                if !ws_ok && !doc_ok {
                    issues.push(ProofreadIssue {
                        id: format!("src-missing-{line_no}"),
                        severity: "warning".to_string(),
                        category: "source_anchor".to_string(),
                        line: line_no,
                        title: format!("源码锚点文件不存在：{src_path}"),
                        detail: "请检查 workspace.json 中的 projectRoot 或源码相对路径。".to_string(),
                    });
                }
            }
        }

        // Check local file/image references (skip regex completely when line has no "](")
        if line.contains("](") {
            for caps in link_re.captures_iter(line) {
                let raw_target = caps.get(1).unwrap().as_str();
                if raw_target.starts_with("http://")
                    || raw_target.starts_with("https://")
                    || raw_target.starts_with("mailto:")
                    || raw_target.starts_with('#')
                    || raw_target.starts_with("data:")
                {
                    continue;
                }
                let path_part = raw_target
                    .split('#')
                    .next()
                    .unwrap_or(raw_target)
                    .split('?')
                    .next()
                    .unwrap_or(raw_target);
                if path_part.is_empty() {
                    continue;
                }
                let decoded = percent_decode_utf8(path_part);
                let candidate = doc_dir.join(&decoded);
                let exists = *exists_cache
                    .entry(candidate.clone())
                    .or_insert_with(|| {
                        resolve_within_roots(&[ws_canon.as_path()], &candidate)
                            .is_some_and(|p| p.exists())
                    });
                if !exists {
                    issues.push(ProofreadIssue {
                        id: format!("broken-link-{line_no}-{path_part}"),
                        severity: "error".to_string(),
                        category: "broken_link".to_string(),
                        line: line_no,
                        title: format!("失效本地引用：{path_part}"),
                        detail: format!("在第 {line_no} 行引用的目标文件在磁盘中不存在。"),
                    });
                } else if path_part.to_ascii_lowercase().ends_with(".pdf") {
                    if let Some(frag) = raw_target.split_once('#').map(|(_, f)| f) {
                        for seg in frag.split('&') {
                            if let Some((k, v)) = seg.split_once('=') {
                                let key = k.trim().to_ascii_lowercase();
                                let val = v.trim();
                                if key == "page" {
                                    if val.parse::<usize>().map(|p| p == 0).unwrap_or(true) {
                                        issues.push(ProofreadIssue {
                                            id: format!("pdf-page-{line_no}-{path_part}"),
                                            severity: "warning".to_string(),
                                            category: "hw_pdf".to_string(),
                                            line: line_no,
                                            title: format!("PDF 页码参数无效：{path_part}"),
                                            detail: format!("`page={val}` 必须为从 1 开始的正整数。"),
                                        });
                                    }
                                } else if key == "rect" {
                                    let parts: Vec<f64> = val
                                        .split(',')
                                        .filter_map(|p| p.trim().parse::<f64>().ok())
                                        .collect();
                                    let valid = parts.len() == 4
                                        && parts.iter().all(|n| n.is_finite() && *n >= 0.0 && *n <= 1000.0)
                                        && parts[2] > parts[0]
                                        && parts[3] > parts[1];
                                    if !valid {
                                        issues.push(ProofreadIssue {
                                            id: format!("pdf-rect-{line_no}-{path_part}"),
                                            severity: "warning".to_string(),
                                            category: "hw_pdf".to_string(),
                                            line: line_no,
                                            title: format!("PDF 裁剪区域坐标无效：{path_part}"),
                                            detail: format!("`rect={val}` 应为 0~1000 归一化坐标 `x1,y1,x2,y2` 且满足 x2>x1, y2>y1。"),
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(issues)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn detects_broken_links_and_large_html_blocks() {
        let dir = tempdir().unwrap();
        let mut md = String::from("# Test\n\n![missing](./nope.png)\n\n<!-- emde:src=\"firmware/uart.c\" symbol=\"UART_Init\" -->\n```html\n");
        for i in 0..85 {
            md.push_str(&format!("<div>line {i}</div>\n"));
        }
        md.push_str("```\n");
        fs::write(dir.path().join("doc.md"), &md).unwrap();

        let issues = scan_markdown_proofread(dir.path(), Some("doc.md"), &md).unwrap();
        assert_eq!(issues.len(), 3);
        assert!(issues.iter().any(|i| i.category == "broken_link"));
        assert!(issues.iter().any(|i| i.category == "source_anchor"));
        assert!(issues.iter().any(|i| i.category == "large_html"));
    }

    #[test]
    fn decodes_percent_encoded_links_and_blocks_workspace_escape() {
        let outer = tempdir().unwrap();
        let ws = outer.path().join("workspace");
        fs::create_dir_all(ws.join("assets")).unwrap();
        fs::write(ws.join("assets/my diagram.png"), b"png").unwrap();
        fs::write(outer.path().join("outside.txt"), b"secret").unwrap();

        let md = "![ok](assets/my%20diagram.png)\n[escape](../outside.txt)\n";
        fs::write(ws.join("doc.md"), md).unwrap();

        let issues = scan_markdown_proofread(&ws, Some("doc.md"), md).unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].category, "broken_link");
        assert!(issues[0].title.contains("../outside.txt"));
    }
}
