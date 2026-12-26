use crate::diff::{compute_hunk_diff, normalize_newlines_cow, TextDiffResult};
use crate::fs::resolve_within_workspace;
use crate::workspace::{normalize_slashes, WorkspaceConfig};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnchorLocator {
    Symbol(String),
    Region(String),
    Lines { start: usize, end: usize },
}

#[derive(Debug, Clone)]
pub struct ParsedAnchor {
    pub raw_comment: String,
    pub src: String,
    pub locator: AnchorLocator,
    pub hash: Option<String>,
    pub line_no: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnchorCheckResult {
    pub anchor_line: usize,
    pub code_start_line: usize,
    pub src: String,
    pub resolved_path: Option<String>,
    pub locator_kind: String, // "symbol" | "region" | "lines"
    pub locator_value: String,
    pub locator_label: String,
    pub status: String, // "synced" | "drifted" | "missing_file" | "missing_anchor"
    pub doc_hash: String,
    pub recorded_hash: Option<String>,
    pub live_hash: Option<String>,
    pub doc_code: String,
    pub live_code: Option<String>,
    pub live_start_line: Option<usize>,
    pub live_end_line: Option<usize>,
    pub diff: Option<TextDiffResult>,
    pub updated_comment: Option<String>,
}

fn anchor_src_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"emde:src="([^"]+)""#).unwrap())
}

fn anchor_sym_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"symbol="([^"]+)""#).unwrap())
}

fn anchor_reg_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"region="([^"]+)""#).unwrap())
}

fn anchor_lines_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"lines="(\d+)(?:\s*-\s*(\d+))?""#).unwrap())
}

fn anchor_hash_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"hash="([0-9a-fA-F]+)""#).unwrap())
}

fn anchor_fence_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\s*)(`{3,}|~{3,})(.*)$").unwrap())
}

/// Normalize CRLF -> LF, strip trailing single newline, and return first 8 hex chars of SHA-256.
pub fn compute_snippet_hash(code: &str) -> String {
    let norm = normalize_newlines_cow(code);
    let trimmed = norm.trim_end_matches('\n');
    let mut hasher = Sha256::new();
    hasher.update(trimmed.as_bytes());
    let digest = hasher.finalize();
    format!("{:02x}{:02x}{:02x}{:02x}", digest[0], digest[1], digest[2], digest[3])
}

/// Parse an HTML comment like:
/// `<!-- emde:src="firmware/Core/Src/uart.c" symbol="UART_Init" hash="8f3a1c2d" -->`
pub fn parse_anchor_comment(comment: &str, line_no: usize) -> Option<ParsedAnchor> {
    let src = anchor_src_re().captures(comment)?.get(1)?.as_str().to_string();

    let locator = if let Some(caps) = anchor_sym_re().captures(comment) {
        AnchorLocator::Symbol(caps.get(1)?.as_str().to_string())
    } else if let Some(caps) = anchor_reg_re().captures(comment) {
        AnchorLocator::Region(caps.get(1)?.as_str().to_string())
    } else {
        let caps = anchor_lines_re().captures(comment)?;
        let start: usize = caps.get(1)?.as_str().parse().ok()?;
        let end: usize = caps
            .get(2)
            .and_then(|m| m.as_str().parse().ok())
            .unwrap_or(start);
        AnchorLocator::Lines {
            start: start.max(1),
            end: end.max(start.max(1)),
        }
    };

    let hash = anchor_hash_re()
        .captures(comment)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_ascii_lowercase());

    Some(ParsedAnchor {
        raw_comment: comment.trim().to_string(),
        src,
        locator,
        hash,
        line_no,
    })
}

/// Build an updated `<!-- emde:src=... hash="<new_hash>" -->` comment preserving attribute order.
pub fn update_anchor_hash(raw_comment: &str, new_hash: &str) -> String {
    let hash_re = anchor_hash_re();
    if hash_re.is_match(raw_comment) {
        hash_re
            .replace(raw_comment, format!(r#"hash="{new_hash}""#))
            .to_string()
    } else if let Some(idx) = raw_comment.rfind("-->") {
        let prefix = raw_comment[..idx].trim_end();
        format!(r#"{prefix} hash="{new_hash}" -->"#)
    } else {
        raw_comment.to_string()
    }
}

/// Extract a named `// emde:region <name>` ... `// emde:endregion` block (1-based line numbers).
pub fn extract_region(source: &str, region_name: &str) -> Option<(usize, usize, String)> {
    let norm = normalize_newlines_cow(source);
    let lines: Vec<&str> = norm.lines().collect();
    let start_pat = format!("emde:region {region_name}");
    let mut start_idx: Option<usize> = None;

    for (i, line) in lines.iter().enumerate() {
        if let Some(s) = start_idx {
            if line.contains("emde:endregion") {
                let snippet = lines[s..i].join("\n");
                return Some((s + 1, i.max(s + 1), snippet));
            }
        } else if let Some(pos) = line.find(&start_pat) {
            let after = &line[pos + start_pat.len()..];
            if after.is_empty()
                || after.starts_with(char::is_whitespace)
                || after.starts_with("*/")
            {
                start_idx = Some(i + 1);
            }
        }
    }
    None
}

/// Extract 1-based inclusive line range `[start, end]`.
pub fn extract_lines(source: &str, start: usize, end: usize) -> Option<(usize, usize, String)> {
    let norm = normalize_newlines_cow(source);
    let lines: Vec<&str> = norm.lines().collect();
    if lines.is_empty() || start == 0 || start > lines.len() {
        return None;
    }
    let s = start - 1;
    let e = end.min(lines.len());
    if s >= e {
        return None;
    }
    Some((start, e, lines[s..e].join("\n")))
}

/// Resolve `src` path against workspace root, `workspace.json.projectRoot`, or current document directory.
pub fn resolve_anchor_source_path(
    workspace_root: &Path,
    config: &WorkspaceConfig,
    current_doc_path: Option<&str>,
    src: &str,
) -> Option<PathBuf> {
    let mut allowed_roots = Vec::new();
    if let Ok(ws_canon) = fs::canonicalize(workspace_root) {
        allowed_roots.push(crate::fs::normalize_path(&ws_canon));
    }

    let mut candidates = Vec::new();
    // 1. Direct relative to workspace_root
    candidates.push(workspace_root.join(src));

    // 2. Relative to configured projectRoot (explicitly authorized in `.emde/workspace.json`)
    if let Some(ref proj) = config.project_root {
        let proj_dir = workspace_root.join(proj);
        if let Ok(proj_canon) = fs::canonicalize(&proj_dir) {
            allowed_roots.push(crate::fs::normalize_path(&proj_canon));
        }
        candidates.push(proj_dir.join(src));
        // If src already starts with projectRoot folder name (e.g. "firmware/Core/Src/uart.c"), also try stripped
        if let Some(proj_name) = proj_dir.file_name().and_then(|n| n.to_str()) {
            let prefix = format!("{proj_name}/");
            if let Some(stripped) = src.strip_prefix(&prefix) {
                candidates.push(proj_dir.join(stripped));
            }
        }
    }

    // 3. Relative to current markdown document's folder
    if let Some(doc_rel) = current_doc_path {
        if let Ok(doc_abs) = resolve_within_workspace(workspace_root, doc_rel) {
            if let Some(doc_dir) = doc_abs.parent() {
                candidates.push(doc_dir.join(src));
            }
        }
    }

    if allowed_roots.is_empty() {
        return None;
    }

    let root_refs: Vec<&Path> = allowed_roots.iter().map(PathBuf::as_path).collect();
    // Canonical containment boundary: reject any `../` or symlink escaping workspace/projectRoot.
    for candidate in candidates {
        if !candidate.is_file() {
            continue;
        }
        if let Some(resolved) = crate::fs::resolve_within_roots(&root_refs, &candidate) {
            return Some(resolved);
        }
    }
    None
}

/// Scan all `<!-- emde:src="..." -->` + immediately following fenced code blocks in a Markdown document,
/// comparing the embedded snapshot against the live source on disk.
pub fn check_document_anchors<F>(
    workspace_root: &Path,
    config: &WorkspaceConfig,
    current_doc_path: Option<&str>,
    markdown: &str,
    symbol_extractor: F,
) -> Vec<AnchorCheckResult>
where
    F: Fn(&str, &str, &str) -> Option<(usize, usize, String)>,
{
    check_document_anchors_with_hooks(
        workspace_root,
        config,
        current_doc_path,
        markdown,
        |path| crate::fs::read_text_auto_encoding(path).ok().map(std::sync::Arc::new),
        |_path, lang, src, sym| symbol_extractor(lang, src, sym),
    )
}

/// Cache-aware variant of [`check_document_anchors`] allowing callers to supply a shared
/// source-file cache (`FILE_CACHE`) and AST-indexed symbol extractor (`extract_symbol_source_from_file`).
pub fn check_document_anchors_with_hooks<R, F>(
    workspace_root: &Path,
    config: &WorkspaceConfig,
    current_doc_path: Option<&str>,
    markdown: &str,
    file_reader: R,
    symbol_extractor: F,
) -> Vec<AnchorCheckResult>
where
    R: Fn(&Path) -> Option<std::sync::Arc<String>>,
    F: Fn(&Path, &str, &str, &str) -> Option<(usize, usize, String)>,
{
    if !markdown.contains("emde:src=") {
        return Vec::new();
    }
    let norm_md = normalize_newlines_cow(markdown);
    let lines: Vec<&str> = norm_md.lines().collect();
    let fence_re = anchor_fence_re();
    let mut resolved_cache: HashMap<String, Option<PathBuf>> = HashMap::new();
    let mut source_cache: HashMap<PathBuf, std::sync::Arc<String>> = HashMap::new();

    let mut results = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.starts_with("<!--") && trimmed.contains("emde:src=") {
            if let Some(anchor) = parse_anchor_comment(trimmed, i + 1) {
                // Look ahead for the paired fenced code block (allowing at most 1 blank line)
                let mut j = i + 1;
                while j < lines.len() && lines[j].trim().is_empty() && j <= i + 2 {
                    j += 1;
                }
                if j < lines.len() {
                    if let Some(caps) = fence_re.captures(lines[j]) {
                        let fence_str = caps.get(2).unwrap().as_str();
                        let info = caps.get(3).unwrap().as_str().trim();
                        let lang = info
                            .split_whitespace()
                            .next()
                            .unwrap_or("c")
                            .to_ascii_lowercase();
                        let f_char = fence_str.chars().next().unwrap();
                        let f_len = fence_str.len();

                        let code_start_line = j + 2; // 1-based first line inside fence
                        let mut k = j + 1;
                        while k < lines.len() {
                            let t = lines[k].trim();
                            if t.len() >= f_len && t.chars().all(|c| c == f_char) {
                                break;
                            }
                            k += 1;
                        }
                        let doc_code = lines[j + 1..k].join("\n");
                        let doc_hash = compute_snippet_hash(&doc_code);

                        let (locator_kind, locator_value, locator_label) = match &anchor.locator {
                            AnchorLocator::Symbol(s) => {
                                ("symbol".to_string(), s.clone(), s.clone())
                            }
                            AnchorLocator::Region(r) => {
                                ("region".to_string(), r.clone(), format!("#{r}"))
                            }
                            AnchorLocator::Lines { start, end } => (
                                "lines".to_string(),
                                format!("{start}-{end}"),
                                format!("L{start}-{end}"),
                            ),
                        };

                        let resolved = resolved_cache
                            .entry(anchor.src.clone())
                            .or_insert_with(|| {
                                resolve_anchor_source_path(
                                    workspace_root,
                                    config,
                                    current_doc_path,
                                    &anchor.src,
                                )
                            })
                            .clone();

                        let entry = match resolved {
                            None => AnchorCheckResult {
                                anchor_line: anchor.line_no,
                                code_start_line,
                                src: anchor.src.clone(),
                                resolved_path: None,
                                locator_kind,
                                locator_value,
                                locator_label,
                                status: "missing_file".to_string(),
                                doc_hash,
                                recorded_hash: anchor.hash.clone(),
                                live_hash: None,
                                doc_code,
                                live_code: None,
                                live_start_line: None,
                                live_end_line: None,
                                diff: None,
                                updated_comment: None,
                            },
                            Some(path) => {
                                let resolved_str =
                                    normalize_slashes(&crate::fs::normalize_path(&path));
                                let source_text = source_cache
                                    .entry(path.clone())
                                    .or_insert_with(|| {
                                        file_reader(&path)
                                            .unwrap_or_else(|| std::sync::Arc::new(String::new()))
                                    });
                                let extracted = match &anchor.locator {
                                    AnchorLocator::Symbol(sym) => {
                                        symbol_extractor(&path, &lang, source_text.as_str(), sym)
                                    }
                                    AnchorLocator::Region(reg) => {
                                        extract_region(source_text.as_str(), reg)
                                    }
                                    AnchorLocator::Lines { start, end } => {
                                        extract_lines(source_text.as_str(), *start, *end)
                                    }
                                };

                                match extracted {
                                    None => AnchorCheckResult {
                                        anchor_line: anchor.line_no,
                                        code_start_line,
                                        src: anchor.src.clone(),
                                        resolved_path: Some(resolved_str),
                                        locator_kind,
                                        locator_value,
                                        locator_label,
                                        status: "missing_anchor".to_string(),
                                        doc_hash,
                                        recorded_hash: anchor.hash.clone(),
                                        live_hash: None,
                                        doc_code,
                                        live_code: None,
                                        live_start_line: None,
                                        live_end_line: None,
                                        diff: None,
                                        updated_comment: None,
                                    },
                                    Some((live_start, live_end, live_code)) => {
                                        let live_hash = compute_snippet_hash(&live_code);
                                        let identical_fast = doc_hash == live_hash
                                            && normalize_newlines_cow(&doc_code)
                                                == normalize_newlines_cow(&live_code);
                                        let (is_synced, diff_opt) = if identical_fast {
                                            (true, None)
                                        } else {
                                            let diff = compute_hunk_diff(&doc_code, &live_code, 2);
                                            let synced = diff.identical && doc_hash == live_hash;
                                            (synced, if synced { None } else { Some(diff) })
                                        };
                                        let status = if is_synced { "synced" } else { "drifted" };
                                        let updated_comment =
                                            Some(update_anchor_hash(&anchor.raw_comment, &live_hash));

                                        AnchorCheckResult {
                                            anchor_line: anchor.line_no,
                                            code_start_line,
                                            src: anchor.src.clone(),
                                            resolved_path: Some(resolved_str),
                                            locator_kind,
                                            locator_value,
                                            locator_label,
                                            status: status.to_string(),
                                            doc_hash,
                                            recorded_hash: anchor.hash.clone(),
                                            live_hash: Some(live_hash),
                                            doc_code,
                                            live_code: Some(live_code),
                                            live_start_line: Some(live_start),
                                            live_end_line: Some(live_end),
                                            diff: diff_opt,
                                            updated_comment,
                                        }
                                    }
                                }
                            }
                        };

                        results.push(entry);
                        i = k + 1;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn extracts_region_lines_and_detects_drift() {
        let dir = tempdir().unwrap();
        let src_dir = dir.path().join("firmware/Core/Src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(
            src_dir.join("uart.c"),
            "// emde:region baud_calc\nuint32_t brr = 0x02D9;\nuint32_t cr1 = 0x200C;\n// emde:endregion\n",
        )
        .unwrap();

        let md = r#"<!-- emde:src="firmware/Core/Src/uart.c" region="baud_calc" hash="00000000" -->
```c
uint32_t brr = 0x0100;
uint32_t cr1 = 0x200C;
```
"#;
        let res = check_document_anchors(
            dir.path(),
            &WorkspaceConfig::default(),
            Some("docs/uart.md"),
            md,
            |_, _, _| None,
        );
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].status, "drifted");
        assert_eq!(res[0].locator_label, "#baud_calc");
        assert!(res[0].diff.as_ref().unwrap().added == 1);
        assert!(res[0]
            .updated_comment
            .as_ref()
            .unwrap()
            .contains(&format!(r#"hash="{}""#, res[0].live_hash.as_ref().unwrap())));
    }

    #[test]
    fn blocks_path_traversal_outside_workspace_and_project_root() {
        let outer = tempdir().unwrap();
        let ws = outer.path().join("docs-repo");
        let ext_proj = outer.path().join("firmware-repo");
        fs::create_dir_all(ws.join("docs")).unwrap();
        fs::create_dir_all(&ext_proj).unwrap();
        fs::write(outer.path().join("secret.txt"), "top-secret").unwrap();
        fs::write(ext_proj.join("drv.c"), "int ok = 1;\n").unwrap();

        let cfg = WorkspaceConfig {
            project_root: Some("../firmware-repo".to_string()),
            ..WorkspaceConfig::default()
        };

        assert!(
            resolve_anchor_source_path(&ws, &cfg, Some("docs/a.md"), "../secret.txt").is_none(),
            "parent traversal outside workspace/projectRoot must be rejected"
        );
        assert!(
            resolve_anchor_source_path(&ws, &cfg, Some("docs/a.md"), "../../secret.txt").is_none(),
            "doc-relative traversal outside workspace/projectRoot must be rejected"
        );
        assert!(
            resolve_anchor_source_path(&ws, &cfg, Some("docs/a.md"), "drv.c").is_some(),
            "configured external projectRoot must remain accessible"
        );
    }

    #[test]
    fn reads_gbk_anchor_source_and_strips_verbatim_prefix() {
        let dir = tempdir().unwrap();
        let src_dir = dir.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();
        let c_text = "// 中文注释\n// emde:region gbk_demo\nint gbk_val = 42;\n// emde:endregion\n";
        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode(c_text);
        fs::write(src_dir.join("gbk.c"), &*gbk_bytes).unwrap();

        let md = r#"<!-- emde:src="src/gbk.c" region="gbk_demo" hash="00000000" -->
```c
int gbk_val = 0;
```
"#;
        let res = check_document_anchors(
            dir.path(),
            &WorkspaceConfig::default(),
            None,
            md,
            |_, _, _| None,
        );
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].status, "drifted");
        assert_eq!(res[0].live_code.as_deref(), Some("int gbk_val = 42;"));
        let resolved = res[0].resolved_path.as_deref().unwrap();
        assert!(!resolved.starts_with("//?/"), "must strip Windows verbatim prefix: {resolved}");
    }
}
