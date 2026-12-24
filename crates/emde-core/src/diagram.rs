use crate::fs::{atomic_write, relative_posix_path, resolve_within_workspace};
use crate::workspace::{ensure_emde_layout, normalize_slashes};
use crate::{EmdeError, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedDiagram {
    pub html_abs_path: String,
    pub png_abs_path: String,
    pub html_file_name: String,
    pub png_file_name: String,
    pub markdown_image_ref: String,
}

/// A minimal 1x1 transparent PNG fallback if frontend snapshot bytes were not provided.
const FALLBACK_PNG_BYTES: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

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
        "diagram".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

/// Extract an inline HTML/SVG block into `.emde/diagrams/<slug>.emde.html` and `<slug>.png`,
/// returning a standard Markdown image link with `#emde=<slug>.emde.html` fragment.
pub fn extract_html_diagram(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    title: &str,
    html_content: &str,
    png_base64: Option<&str>,
) -> Result<ExtractedDiagram> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let diagrams_dir = emde_dir.join("diagrams");

    let mut hasher = Sha256::new();
    hasher.update(html_content.as_bytes());
    let short_hash = format!("{:x}", hasher.finalize())[..6].to_string();

    let base_slug = sanitize_slug(title);
    let stem = format!("{base_slug}_{short_hash}");
    let html_file_name = format!("{stem}.emde.html");
    let png_file_name = format!("{stem}.png");

    let html_path = diagrams_dir.join(&html_file_name);
    let png_path = diagrams_dir.join(&png_file_name);

    atomic_write(&html_path, html_content.as_bytes())?;

    let png_bytes = match png_base64 {
        Some(data) if !data.trim().is_empty() => {
            let stripped = data
                .trim()
                .strip_prefix("data:image/png;base64,")
                .unwrap_or(data.trim());
            base64::engine::general_purpose::STANDARD
                .decode(stripped)
                .map_err(|e| EmdeError::InvalidPath(format!("Invalid PNG base64: {e}")))?
        }
        _ => FALLBACK_PNG_BYTES.to_vec(),
    };
    atomic_write(&png_path, &png_bytes)?;

    let doc_dir = match current_doc_path {
        Some(doc) => {
            let resolved = resolve_within_workspace(workspace_root, doc)?;
            resolved
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| workspace_root.to_path_buf())
        }
        None => workspace_root.to_path_buf(),
    };

    let rel_png = relative_posix_path(&doc_dir, &png_path);
    let safe_alt = if title.trim().is_empty() {
        stem.as_str()
    } else {
        title.trim()
    };
    let markdown_image_ref = format!("![{safe_alt}]({rel_png}#emde={html_file_name})");

    Ok(ExtractedDiagram {
        html_abs_path: normalize_slashes(&html_path),
        png_abs_path: normalize_slashes(&png_path),
        html_file_name,
        png_file_name,
        markdown_image_ref,
    })
}

/// Read an extracted sidecar diagram `.emde.html` given either its filename or relative path from current doc.
pub fn read_diagram_source(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    png_src: &str,
    emde_param: &str,
) -> Result<String> {
    // 1. Try sibling of the referenced png
    if let Some(doc) = current_doc_path {
        if let Ok(resolved_doc) = resolve_within_workspace(workspace_root, doc) {
            if let Some(doc_dir) = resolved_doc.parent() {
                let png_clean = png_src.split('#').next().unwrap_or(png_src);
                let png_path = doc_dir.join(png_clean);
                if let Some(diag_dir) = png_path.parent() {
                    let candidate = diag_dir.join(emde_param);
                    if let Ok(safe) = resolve_within_workspace(
                        workspace_root,
                        &candidate.to_string_lossy(),
                    ) {
                        if safe.is_file() {
                            return Ok(fs::read_to_string(safe)?);
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback to .emde/diagrams/<emde_param>
    let fallback = workspace_root.join(".emde").join("diagrams").join(emde_param);
    let safe = resolve_within_workspace(workspace_root, &fallback.to_string_lossy())?;
    Ok(fs::read_to_string(safe)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn extracts_diagram_and_builds_standard_markdown_link() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("docs");
        fs::create_dir_all(&docs).unwrap();
        let doc = docs.join("uart.md");
        fs::write(&doc, "# UART").unwrap();

        let res = extract_html_diagram(
            dir.path(),
            Some("docs/uart.md"),
            "DMA 双缓冲流程",
            "<html><body><div>DMA</div></body></html>",
            None,
        )
        .unwrap();

        assert!(Path::new(&res.html_abs_path).is_file());
        assert!(Path::new(&res.png_abs_path).is_file());
        assert!(res.markdown_image_ref.starts_with("![DMA 双缓冲流程](../.emde/diagrams/"));
        assert!(res.markdown_image_ref.contains("#emde="));
        assert!(res.markdown_image_ref.ends_with(".emde.html)"));

        let loaded = read_diagram_source(
            dir.path(),
            Some("docs/uart.md"),
            &format!("../.emde/diagrams/{}", res.png_file_name),
            &res.html_file_name,
        )
        .unwrap();
        assert!(loaded.contains("<div>DMA</div>"));
    }
}
