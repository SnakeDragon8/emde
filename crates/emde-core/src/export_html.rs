//! Self-contained offline single-file interactive HTML exporter.
//!
//! Embeds the prebuilt zero-IPC `packages/viewer` IIFE bundle (`viewer.bundle.js` + `viewer.bundle.css`)
//! alongside a frozen JSON snapshot of the Markdown document and all Rust-computed engineering data
//! (Hex/HexDiff, SVD Reg/RegDiff, C struct layouts, layered annotations, local images, diagrams, and
//! pre-rendered Mermaid SVGs) under a strict offline Content-Security-Policy.

use crate::annotation::AnnotationDocument;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;

pub const VIEWER_JS: &str = include_str!("../assets/viewer.bundle.js");
pub const VIEWER_CSS: &str = include_str!("../assets/viewer.bundle.css");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenAnnotationPayload {
    pub doc: AnnotationDocument,
    pub base_image_data_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenExportPayload {
    pub title: String,
    pub markdown: String,
    pub theme: String,
    pub exported_at: String,
    pub hex_blocks: BTreeMap<String, Value>,
    pub hex_diff_blocks: BTreeMap<String, Value>,
    pub reg_blocks: BTreeMap<String, Value>,
    pub reg_diff_blocks: BTreeMap<String, Value>,
    #[serde(default)]
    pub memmap_blocks: BTreeMap<String, Value>,
    #[serde(default)]
    pub calc_blocks: BTreeMap<String, Value>,
    pub struct_layouts: BTreeMap<String, Value>,
    pub annotations: BTreeMap<String, FrozenAnnotationPayload>,
    pub inline_images: BTreeMap<String, String>,
    pub diagrams: BTreeMap<String, String>,
    pub mermaid_svgs: BTreeMap<String, String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportHtmlResult {
    pub output_path: String,
    pub bytes_written: usize,
    pub warnings: Vec<String>,
}

/// Extract optional leading YAML frontmatter (`---\n...\n---`) and the remaining document body,
/// matching the exact stripping behavior of `packages/viewer/src/ViewerApp.tsx`.
pub fn extract_frontmatter_and_body(markdown: &str) -> (Option<&str>, &str) {
    let rest = if let Some(r) = markdown.strip_prefix("---\r\n") {
        r
    } else if let Some(r) = markdown.strip_prefix("---\n") {
        r
    } else {
        return (None, markdown);
    };

    let mut offset = 0usize;
    for segment in rest.split_inclusive('\n') {
        let line = segment.trim_end_matches(['\r', '\n']);
        if line == "---" {
            let yaml = &rest[..offset];
            let body = &rest[offset + segment.len()..];
            return (Some(yaml), body);
        }
        offset += segment.len();
    }
    if rest[offset..].trim_end_matches('\r') == "---" {
        return (Some(&rest[..offset]), "");
    }
    (None, markdown)
}

pub fn validate_html_output_path(path: &Path) -> std::result::Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "html" && ext != "htm" {
        return Err("导出文件路径必须以 .html 或 .htm 结尾".to_string());
    }
    Ok(())
}

pub fn now_exported_timestamp() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M").to_string()
}

pub fn mime_for_image_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

pub fn encode_image_data_url(path: &Path, bytes: &[u8]) -> String {
    let mime = mime_for_image_path(path);
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    format!("data:{mime};base64,{b64}")
}

fn escape_html_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Safely escape JSON embedded inside `<script type="application/json">` so sequences like
/// `</script>`, `<!--`, `-->`, or JS line separators cannot break out of the script element.
pub fn escape_json_for_script_tag(json: &str) -> String {
    let mut out = String::with_capacity(json.len() + 32);
    for ch in json.chars() {
        match ch {
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out
}

fn replace_closing_tag_ci(src: &str, needle_lower: &str, replacement: &str) -> String {
    let bytes = src.as_bytes();
    let needle = needle_lower.as_bytes();
    let nlen = needle.len();
    if bytes.len() < nlen || nlen < 2 {
        return src.to_string();
    }
    let mut out = String::with_capacity(src.len());
    let mut i = 0usize;
    let mut last = 0usize;
    while i + nlen <= bytes.len() {
        if bytes[i] == b'<'
            && bytes[i + 1] == b'/'
            && bytes[i..i + nlen].eq_ignore_ascii_case(needle)
        {
            out.push_str(&src[last..i]);
            out.push_str(replacement);
            i += nlen;
            last = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&src[last..]);
    out
}

/// Strip embedded Base64 `@font-face { font-family: KaTeX_... }` rules from the prebuilt
/// offline viewer CSS when exporting a document without math (`$`), saving ~347 KB per HTML file.
fn strip_katex_font_faces(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(pos) = rest.find("@font-face") {
        out.push_str(&rest[..pos]);
        let after_at = &rest[pos..];
        let Some(open) = after_at.find('{') else {
            out.push_str(after_at);
            return out;
        };
        let mut depth = 0usize;
        let mut close_idx = None;
        for (idx, b) in after_at.bytes().enumerate().skip(open) {
            if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
                if depth == 0 {
                    close_idx = Some(idx);
                    break;
                }
            }
        }
        let Some(end) = close_idx else {
            out.push_str(after_at);
            return out;
        };
        let block = &after_at[..=end];
        if !block.contains("KaTeX_") {
            out.push_str(block);
        }
        rest = &after_at[end + 1..];
    }
    out.push_str(rest);
    out
}

fn cached_safe_css(include_katex_fonts: bool) -> &'static str {
    static SAFE_CSS_FULL: OnceLock<String> = OnceLock::new();
    static SAFE_CSS_NO_MATH: OnceLock<String> = OnceLock::new();
    let full = SAFE_CSS_FULL.get_or_init(|| replace_closing_tag_ci(VIEWER_CSS, "</style", "<\\/style"));
    if include_katex_fonts {
        full.as_str()
    } else {
        SAFE_CSS_NO_MATH
            .get_or_init(|| strip_katex_font_faces(full))
            .as_str()
    }
}

fn cached_safe_js() -> &'static str {
    static SAFE_JS: OnceLock<String> = OnceLock::new();
    SAFE_JS
        .get_or_init(|| replace_closing_tag_ci(VIEWER_JS, "</script", "<\\/script"))
        .as_str()
}

/// Accurate Markdown math detector ignoring fenced code blocks and inline code spans so
/// shell variables (`$PATH`, `$(CFLAGS)`) or currency (`$10`) never pull +347 KB KaTeX fonts.
fn markdown_has_math(markdown: &str) -> bool {
    if !markdown.contains('$') {
        return false;
    }
    let mut in_fence = false;
    let mut fence_ch = '`';
    let mut fence_len = 0usize;
    let mut display_open = false;

    for line in markdown.lines() {
        let trimmed = line.trim_start();
        if !in_fence {
            if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
                fence_ch = trimmed.chars().next().unwrap_or('`');
                fence_len = trimmed.chars().take_while(|&c| c == fence_ch).count();
                in_fence = true;
                continue;
            }
        } else {
            let close_len = trimmed.chars().take_while(|&c| c == fence_ch).count();
            if close_len >= fence_len && trimmed[close_len..].trim().is_empty() {
                in_fence = false;
            }
            continue;
        }

        // Strip inline code spans (`...`) on this line before scanning for math delimiters
        let bytes = line.as_bytes();
        let mut i = 0usize;
        let mut in_code = false;
        let mut code_ticks = 0usize;
        let mut inline_open = false;
        let mut inline_has_content = false;

        while i < bytes.len() {
            if bytes[i] == b'`' {
                let start = i;
                while i < bytes.len() && bytes[i] == b'`' {
                    i += 1;
                }
                let run = i - start;
                if !in_code {
                    in_code = true;
                    code_ticks = run;
                } else if run == code_ticks {
                    in_code = false;
                }
                continue;
            }
            if in_code {
                i += 1;
                continue;
            }
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if bytes[i] == b'$' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'$' {
                    if display_open {
                        return true;
                    }
                    display_open = true;
                    i += 2;
                    continue;
                }
                if !inline_open {
                    inline_open = true;
                    inline_has_content = false;
                } else if inline_has_content {
                    return true;
                } else {
                    inline_open = false;
                }
                i += 1;
                continue;
            }
            if inline_open && !bytes[i].is_ascii_whitespace() {
                inline_has_content = true;
            }
            i += 1;
        }
    }
    false
}

/// Assemble a complete, strictly offline single-file HTML5 document containing the viewer runtime,
/// CSS tokens/themes, and the frozen document snapshot payload.
pub fn build_self_contained_html(payload: &FrozenExportPayload) -> String {
    let theme = match payload.theme.as_str() {
        "dark" | "sepia" | "light" => payload.theme.as_str(),
        _ => "light",
    };
    let safe_title = escape_html_text(if payload.title.trim().is_empty() {
        "EMDE 离线交互文档"
    } else {
        payload.title.trim()
    });
    let raw_json = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    let safe_json = escape_json_for_script_tag(&raw_json);
    let has_math = markdown_has_math(&payload.markdown);
    let safe_css = cached_safe_css(has_math);
    let safe_js = cached_safe_js();

    let mut html = String::with_capacity(safe_css.len() + safe_js.len() + safe_json.len() + 1024);
    html.push_str("<!DOCTYPE html>\n<html lang=\"zh-CN\" data-theme=\"");
    html.push_str(theme);
    html.push_str("\">\n<head>\n<meta charset=\"UTF-8\" />\n");
    html.push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n");
    html.push_str(
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; child-src blob: data:;\" />\n",
    );
    html.push_str("<title>");
    html.push_str(&safe_title);
    html.push_str("</title>\n<style>\n");
    html.push_str(safe_css);
    html.push_str("\n</style>\n</head>\n<body>\n<div id=\"emde-viewer-root\"></div>\n");
    html.push_str("<script id=\"emde-export-payload\" type=\"application/json\">");
    html.push_str(&safe_json);
    html.push_str("</script>\n<script>\n");
    html.push_str(safe_js);
    html.push_str("\n</script>\n</body>\n</html>\n");
    html
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_closing_script_tags_and_includes_offline_csp() {
        let payload = FrozenExportPayload {
            title: "Test <Doc> & \"Export\"".to_string(),
            markdown: "# Hello\n\n</script><script>alert(1)</script>".to_string(),
            theme: "dark".to_string(),
            exported_at: "2026-12-24 20:00".to_string(),
            hex_blocks: BTreeMap::new(),
            hex_diff_blocks: BTreeMap::new(),
            reg_blocks: BTreeMap::new(),
            reg_diff_blocks: BTreeMap::new(),
            memmap_blocks: BTreeMap::new(),
            calc_blocks: BTreeMap::new(),
            struct_layouts: BTreeMap::new(),
            annotations: BTreeMap::new(),
            inline_images: BTreeMap::new(),
            diagrams: BTreeMap::new(),
            mermaid_svgs: BTreeMap::new(),
            warnings: Vec::new(),
        };

        let html = build_self_contained_html(&payload);
        assert!(html.contains("data-theme=\"dark\""));
        assert!(html.contains("default-src 'none'"));
        assert!(html.contains("Test &lt;Doc&gt; &amp; &quot;Export&quot;"));
        assert!(html.contains("\\u003c/script\\u003e"));
        assert!(!html.contains("</script><script>alert(1)</script>"));
        assert!(html.contains("<div id=\"emde-viewer-root\"></div>"));
        assert!(!VIEWER_JS.is_empty());
        assert!(!VIEWER_CSS.is_empty());
    }

    #[test]
    fn strips_frontmatter_matching_viewer_app() {
        let md = "---\nsvd: STM32F407.svd\n---\n# Title\n\n```hex\nAA BB\n```\n";
        let (fm, body) = extract_frontmatter_and_body(md);
        assert_eq!(fm.unwrap().trim(), "svd: STM32F407.svd");
        assert!(body.starts_with("# Title"));
    }

    #[test]
    fn strips_katex_fonts_when_markdown_has_no_math() {
        let base = FrozenExportPayload {
            title: "Plain".to_string(),
            markdown: "# Plain Firmware Spec\n\nNo equations here.".to_string(),
            theme: "light".to_string(),
            exported_at: "2026-12-25 21:00".to_string(),
            hex_blocks: BTreeMap::new(),
            hex_diff_blocks: BTreeMap::new(),
            reg_blocks: BTreeMap::new(),
            reg_diff_blocks: BTreeMap::new(),
            memmap_blocks: BTreeMap::new(),
            calc_blocks: BTreeMap::new(),
            struct_layouts: BTreeMap::new(),
            annotations: BTreeMap::new(),
            inline_images: BTreeMap::new(),
            diagrams: BTreeMap::new(),
            mermaid_svgs: BTreeMap::new(),
            warnings: Vec::new(),
        };
        let mut with_math = base.clone();
        with_math.markdown = "# Motor FOC\n\n$$i_q = K_p \\cdot e$$".to_string();

        let plain_html = build_self_contained_html(&base);
        let math_html = build_self_contained_html(&with_math);
        assert!(
            math_html.len() > plain_html.len() + 100_000,
            "expected stripping KaTeX fonts on non-math docs to save >100 KB (plain={}, math={})",
            plain_html.len(),
            math_html.len()
        );
        assert!(math_html.contains("KaTeX_"));
        assert!(!plain_html.contains("@font-face{font-family:KaTeX_"));
    }

    #[test]
    fn ignores_shell_vars_and_code_dollar_signs_when_detecting_math() {
        assert!(!markdown_has_math(
            "# Makefile\n\nRun `echo $PATH` and price $10.\n\n```bash\necho $HOME $(CFLAGS)\n```\n"
        ));
        assert!(!markdown_has_math("Use `$a + b$` inside inline code only."));
        assert!(markdown_has_math("Ohm's law: $V = I \\cdot R$ in prose."));
        assert!(markdown_has_math("Block formula:\n\n$$\nf_c = \\frac{1}{2\\pi R C}\n$$\n"));
    }
}
