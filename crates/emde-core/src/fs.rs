use crate::workspace::{ensure_emde_layout, normalize_slashes};
use crate::{EmdeError, Result};
use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub name: String,
    pub path: String,
    pub rel_path: String,
    pub is_dir: bool,
    #[serde(default)]
    pub children: Vec<TreeNode>,
}

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "__pycache__",
];

/// Safely resolve a path inside `workspace_root`, rejecting `..` escapes.
pub fn resolve_within_workspace(workspace_root: &Path, rel_or_abs: &str) -> Result<PathBuf> {
    let root_canon = fs::canonicalize(workspace_root)
        .unwrap_or_else(|_| workspace_root.to_path_buf());
    let input = Path::new(rel_or_abs);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        root_canon.join(input)
    };

    let normalized = normalize_lexical(&candidate);
    let root_norm = normalize_lexical(&root_canon);
    if !normalized.starts_with(&root_norm) {
        return Err(EmdeError::PathEscape(rel_or_abs.to_string()));
    }
    Ok(normalized)
}

pub fn normalize_lexical(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let clean_path = Path::new(stripped);
    let mut out = PathBuf::new();
    for comp in clean_path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Compute relative path with forward slashes from `from_dir` to `to_path`.
pub fn relative_posix_path(from_dir: &Path, to_path: &Path) -> String {
    let from = normalize_lexical(from_dir);
    let to = normalize_lexical(to_path);

    let from_comps: Vec<_> = from.components().collect();
    let to_comps: Vec<_> = to.components().collect();

    let mut common = 0;
    while common < from_comps.len()
        && common < to_comps.len()
        && from_comps[common] == to_comps[common]
    {
        common += 1;
    }

    let mut parts: Vec<String> = Vec::new();
    for _ in common..from_comps.len() {
        parts.push("..".to_string());
    }
    for comp in &to_comps[common..] {
        parts.push(comp.as_os_str().to_string_lossy().to_string());
    }
    if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

pub fn list_workspace_tree(workspace_root: &Path, max_depth: usize) -> Result<Vec<TreeNode>> {
    let root_norm = normalize_lexical(workspace_root);
    walk_dir(&root_norm, &root_norm, 0, max_depth)
}

fn walk_dir(root: &Path, dir: &Path, depth: usize, max_depth: usize) -> Result<Vec<TreeNode>> {
    if depth > max_depth {
        return Ok(Vec::new());
    }
    let mut dirs = Vec::new();
    let mut files = Vec::new();

    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let file_type = entry.file_type()?;

        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) {
                continue;
            }
            // Hide .emde/cache from tree, keep .emde visible if user wants workspace.json
            let rel_path = relative_posix_path(root, &path);
            if rel_path == ".emde/cache" {
                continue;
            }
            let children = walk_dir(root, &path, depth + 1, max_depth)?;
            dirs.push(TreeNode {
                name,
                path: normalize_slashes(&path),
                rel_path,
                is_dir: true,
                children,
            });
        } else if file_type.is_file() {
            let rel_path = relative_posix_path(root, &path);
            files.push(TreeNode {
                name,
                path: normalize_slashes(&path),
                rel_path,
                is_dir: false,
                children: Vec::new(),
            });
        }
    }

    dirs.sort_by_cached_key(|n| n.name.to_lowercase());
    files.sort_by_cached_key(|n| n.name.to_lowercase());
    dirs.extend(files);
    Ok(dirs)
}

pub fn read_text_file(workspace_root: &Path, rel_or_abs: &str) -> Result<String> {
    let full = resolve_within_workspace(workspace_root, rel_or_abs)?;
    Ok(fs::read_to_string(full)?)
}

pub fn write_text_file(workspace_root: &Path, rel_or_abs: &str, content: &str) -> Result<()> {
    let full = resolve_within_workspace(workspace_root, rel_or_abs)?;
    if let Some(parent) = full.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(full, content)?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatInfo {
    pub exists: bool,
    pub mtime_ms: u64,
    pub size: u64,
}

pub fn stat_workspace_file(workspace_root: &Path, rel_or_abs: &str) -> Result<FileStatInfo> {
    let full = resolve_within_workspace(workspace_root, rel_or_abs)?;
    match fs::metadata(&full) {
        Ok(meta) => {
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            Ok(FileStatInfo {
                exists: true,
                mtime_ms,
                size: meta.len(),
            })
        }
        Err(_) => Ok(FileStatInfo {
            exists: false,
            mtime_ms: 0,
            size: 0,
        }),
    }
}

pub fn create_workspace_dir(workspace_root: &Path, rel_path: &str) -> Result<()> {
    let full = resolve_within_workspace(workspace_root, rel_path)?;
    if full.exists() {
        return Err(EmdeError::InvalidPath(format!("目录已存在：{rel_path}")));
    }
    fs::create_dir_all(&full)?;
    Ok(())
}

pub fn rename_workspace_entry(
    workspace_root: &Path,
    old_rel: &str,
    new_rel: &str,
) -> Result<()> {
    let src = resolve_within_workspace(workspace_root, old_rel)?;
    let dst = resolve_within_workspace(workspace_root, new_rel)?;
    if !src.exists() {
        return Err(EmdeError::InvalidPath(format!("源路径不存在：{old_rel}")));
    }
    if dst.exists() {
        return Err(EmdeError::InvalidPath(format!("目标已存在：{new_rel}")));
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&src, &dst)?;
    Ok(())
}

pub fn delete_workspace_entry(workspace_root: &Path, rel_path: &str) -> Result<()> {
    let target = resolve_within_workspace(workspace_root, rel_path)?;
    let root_norm = normalize_lexical(workspace_root);
    if target == root_norm {
        return Err(EmdeError::InvalidPath("不能删除工作区根目录".to_string()));
    }
    if target.is_dir() {
        fs::remove_dir_all(&target)?;
    } else if target.is_file() {
        fs::remove_file(&target)?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAsset {
    pub abs_path: String,
    pub markdown_path: String,
    pub file_name: String,
}

/// Save a pasted image (base64 encoded bytes) to `.emde/assets/` and return its relative path
/// from `current_doc_path`.
pub fn save_pasted_asset(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    ext: &str,
    base64_data: &str,
) -> Result<SavedAsset> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let clean_ext = ext
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>();
    let ext_final = if clean_ext.is_empty() {
        "png".to_string()
    } else {
        clean_ext.to_lowercase()
    };

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.trim())
        .map_err(|e| EmdeError::InvalidPath(format!("Invalid base64 image data: {e}")))?;

    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let hash_hex = format!("{:x}", hasher.finalize());
    let short_hash = &hash_hex[..8];
    let stamp = Utc::now().format("%Y%m%d_%H%M%S");
    let file_name = format!("paste_{stamp}_{short_hash}.{ext_final}");
    let target = emde_dir.join("assets").join(&file_name);
    fs::write(&target, bytes)?;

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

    let markdown_path = relative_posix_path(&doc_dir, &target);
    Ok(SavedAsset {
        abs_path: normalize_slashes(&target),
        markdown_path,
        file_name,
    })
}

/// Save a pasted/dropped image next to a standalone external `.md` file inside `./assets/`,
/// avoiding polluting loose directories (like Desktop) with a `.emde/` config folder.
pub fn save_external_pasted_asset(
    doc_abs_path: &Path,
    ext: &str,
    base64_data: &str,
) -> Result<SavedAsset> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.trim())
        .map_err(|e| EmdeError::InvalidPath(format!("Invalid base64 image data: {e}")))?;
    save_external_asset_bytes(doc_abs_path, ext, &bytes)
}

pub fn save_external_asset_bytes(
    doc_abs_path: &Path,
    ext: &str,
    bytes: &[u8],
) -> Result<SavedAsset> {
    let doc_dir = doc_abs_path
        .parent()
        .ok_or_else(|| EmdeError::InvalidPath(doc_abs_path.display().to_string()))?;
    let assets_dir = doc_dir.join("assets");
    fs::create_dir_all(&assets_dir)?;

    let clean_ext = ext
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>();
    let ext_final = if clean_ext.is_empty() {
        "png".to_string()
    } else {
        clean_ext.to_lowercase()
    };

    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let hash_hex = format!("{:x}", hasher.finalize());
    let short_hash = &hash_hex[..8];
    let stamp = Utc::now().format("%Y%m%d_%H%M%S");
    let file_name = format!("paste_{stamp}_{short_hash}.{ext_final}");
    let target = assets_dir.join(&file_name);
    fs::write(&target, bytes)?;

    Ok(SavedAsset {
        abs_path: normalize_slashes(&target),
        markdown_path: format!("assets/{file_name}"),
        file_name,
    })
}

pub fn save_workspace_asset_bytes(
    workspace_root: &Path,
    current_doc_path: Option<&str>,
    ext: &str,
    bytes: &[u8],
) -> Result<SavedAsset> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let clean_ext = ext
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>();
    let ext_final = if clean_ext.is_empty() {
        "png".to_string()
    } else {
        clean_ext.to_lowercase()
    };

    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let hash_hex = format!("{:x}", hasher.finalize());
    let short_hash = &hash_hex[..8];
    let stamp = Utc::now().format("%Y%m%d_%H%M%S");
    let file_name = format!("paste_{stamp}_{short_hash}.{ext_final}");
    let target = emde_dir.join("assets").join(&file_name);
    fs::write(&target, bytes)?;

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

    let markdown_path = relative_posix_path(&doc_dir, &target);
    Ok(SavedAsset {
        abs_path: normalize_slashes(&target),
        markdown_path,
        file_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn rejects_path_escape() {
        let dir = tempdir().unwrap();
        let err = resolve_within_workspace(dir.path(), "../../etc/passwd");
        assert!(err.is_err());
    }

    #[test]
    fn computes_relative_paths_across_nested_docs() {
        let from = Path::new("/repo/docs/hw");
        let to = Path::new("/repo/.emde/diagrams/dma_flow.png");
        assert_eq!(
            relative_posix_path(from, to),
            "../../.emde/diagrams/dma_flow.png"
        );
    }

    #[test]
    fn saves_pasted_asset_into_emde_assets() {
        let dir = tempdir().unwrap();
        let docs = dir.path().join("docs");
        fs::create_dir_all(&docs).unwrap();
        let doc = docs.join("notes.md");
        fs::write(&doc, "# Notes").unwrap();

        let png_stub = base64::engine::general_purpose::STANDARD.encode(b"PNGDATA");
        let saved = save_pasted_asset(dir.path(), Some("docs/notes.md"), "png", &png_stub).unwrap();
        assert!(saved.markdown_path.starts_with("../.emde/assets/paste_"));
        assert!(Path::new(&saved.abs_path).is_file());
    }

    #[test]
    fn creates_renames_stats_and_deletes_workspace_entries() {
        let dir = tempdir().unwrap();
        create_workspace_dir(dir.path(), "docs/sub").unwrap();
        write_text_file(dir.path(), "docs/sub/a.md", "# A").unwrap();
        let st = stat_workspace_file(dir.path(), "docs/sub/a.md").unwrap();
        assert!(st.exists && st.size >= 3);
        rename_workspace_entry(dir.path(), "docs/sub/a.md", "docs/sub/b.md").unwrap();
        assert!(dir.path().join("docs/sub/b.md").is_file());
        delete_workspace_entry(dir.path(), "docs/sub").unwrap();
        assert!(!dir.path().join("docs/sub").exists());
    }
}
