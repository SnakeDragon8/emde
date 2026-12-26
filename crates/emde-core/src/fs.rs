use crate::workspace::ensure_emde_layout;
use crate::{EmdeError, Result};
use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static ATOMIC_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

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
    "Objects",
    "Listings",
    "Debug",
    "Release",
    "CMakeFiles",
];

/// Strip Windows verbatim prefixes (`\\?\UNC\` and `\\?\`), normalize drive-letter casing on
/// Windows, and resolve `.` / `..` components without popping past path prefixes/roots.
pub fn normalize_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped: String = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };

    #[cfg(windows)]
    let cleaned_input = {
        let mut s = stripped.replace('/', "\\");
        let bytes = s.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_lowercase() {
            let upper = (bytes[0] as char).to_ascii_uppercase();
            s.replace_range(0..1, &upper.to_string());
        }
        s
    };
    #[cfg(not(windows))]
    let cleaned_input = stripped;

    let clean_path = Path::new(&cleaned_input);
    let mut out = PathBuf::new();
    for comp in clean_path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

/// Backward-compatible alias for [`normalize_path`].
pub fn normalize_lexical(path: &Path) -> PathBuf {
    normalize_path(path)
}

/// Canonicalize an existing path and strip Windows `\\?\` / `\\?\UNC\` verbatim prefixes.
pub fn canonical_normalized(path: &Path) -> PathBuf {
    match fs::canonicalize(path) {
        Ok(c) => normalize_path(&c),
        Err(_) => normalize_path(path),
    }
}

/// Normalize a path (stripping Windows `\\?\` / `\\?\UNC\` prefixes and lexical `.`/`..`) and
/// format with POSIX forward slashes for cross-layer DTOs and display paths.
pub fn normalize_slashes(path: &Path) -> String {
    if path.as_os_str().is_empty() {
        return String::new();
    }
    normalize_path(path).to_string_lossy().replace('\\', "/")
}

/// Atomically write `bytes` to `path` using a unique sibling temporary file + rename so crashes
/// or concurrent writes never truncate or corrupt user documents or configuration files.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp_name = format!(".{file_name}.{pid}.{seq}.tmp");
    let tmp_path = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(&tmp_name),
        _ => PathBuf::from(&tmp_name),
    };
    if let Err(err) = fs::write(&tmp_path, bytes) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// Case-insensitive path-boundary prefix check on Windows, exact component check elsewhere.
#[cfg(windows)]
pub fn path_starts_with_norm(path: &Path, prefix: &Path) -> bool {
    let p_str = path.to_string_lossy().replace('/', "\\");
    let pre_str = prefix.to_string_lossy().replace('/', "\\");
    let pre_trim = pre_str.trim_end_matches('\\');
    if pre_trim.is_empty() {
        return false;
    }
    if p_str.len() < pre_trim.len() {
        return false;
    }
    if !p_str[..pre_trim.len()].eq_ignore_ascii_case(pre_trim) {
        return false;
    }
    p_str.len() == pre_trim.len() || p_str.as_bytes()[pre_trim.len()] == b'\\'
}

#[cfg(not(windows))]
pub fn path_starts_with_norm(path: &Path, prefix: &Path) -> bool {
    path.starts_with(prefix)
}

/// Case-insensitive path equality on Windows, exact normalized equality elsewhere.
#[cfg(windows)]
pub fn paths_equal_norm(a: &Path, b: &Path) -> bool {
    let a_str = normalize_path(a)
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_string();
    let b_str = normalize_path(b)
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_string();
    a_str.eq_ignore_ascii_case(&b_str)
}

#[cfg(not(windows))]
pub fn paths_equal_norm(a: &Path, b: &Path) -> bool {
    normalize_path(a) == normalize_path(b)
}

/// Resolve `candidate` to its real canonical target while supporting non-existent leaf paths:
/// - If `candidate` exists (resolving symlinks/junctions), returns its canonical normalized path.
/// - Otherwise, rejects dangling symlinks and canonicalizes the nearest existing ancestor before
///   re-appending the remaining relative tail, ensuring symlinks/junctions can never escape a root.
fn canonical_resolve_candidate(candidate: &Path) -> Option<PathBuf> {
    if let Ok(canon) = fs::canonicalize(candidate) {
        return Some(normalize_path(&canon));
    }
    let lex = normalize_path(candidate);
    if let Ok(canon) = fs::canonicalize(&lex) {
        return Some(normalize_path(&canon));
    }

    // Walk up until we reach an existing ancestor, rejecting any dangling symlink along the way.
    let mut cur = lex.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(meta) = fs::symlink_metadata(cur) {
            if meta.file_type().is_symlink() {
                // `canonicalize` failed yet symlink metadata exists -> dangling symlink.
                return None;
            }
            let base = match fs::canonicalize(cur) {
                Ok(c) => normalize_path(&c),
                Err(_) => return None,
            };
            let mut out = base;
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return Some(normalize_path(&out));
        }
        let name = cur.file_name()?.to_os_string();
        tail.push(name);
        cur = cur.parent()?;
    }
}

/// Resolve `candidate` and verify via canonical containment that it lies strictly inside at least
/// one directory in `roots` (protecting against `../`, symlinks, NTFS junctions, and dangling links).
pub fn resolve_within_roots(roots: &[&Path], candidate: &Path) -> Option<PathBuf> {
    let resolved = canonical_resolve_candidate(candidate)?;
    for root in roots {
        let root_canon = canonical_normalized(root);
        if path_starts_with_norm(&resolved, &root_canon) {
            return Some(resolved);
        }
    }
    None
}

/// Safely resolve a path inside `workspace_root`, rejecting `..`, symlinks, and junctions that
/// escape the canonical workspace boundary.
pub fn resolve_within_workspace(workspace_root: &Path, rel_or_abs: &str) -> Result<PathBuf> {
    let root_canon = canonical_normalized(workspace_root);
    let input = Path::new(rel_or_abs);
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        root_canon.join(input)
    };

    let Some(resolved) = resolve_within_roots(&[&root_canon], &candidate) else {
        return Err(EmdeError::PathEscape(rel_or_abs.to_string()));
    };
    Ok(resolved)
}

/// Decode text/source bytes cleanly:
/// 1. Fast UTF-8 path (stripping UTF-8 BOM if present).
/// 2. UTF-16 LE / BE BOM decoding.
/// 3. GB18030 (superset of GBK / GB2312) fallback so Chinese embedded Keil/IAR files are never
///    dropped or corrupted with U+FFFD replacement characters.
pub fn decode_text_bytes(bytes: Vec<u8>) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(&bytes[3..]) {
            return s.to_string();
        }
        let (cow, _, _) = encoding_rs::GB18030.decode(&bytes[3..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return cow.into_owned();
    }
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(err) => {
            let raw = err.into_bytes();
            let (cow, _, _) = encoding_rs::GB18030.decode(&raw);
            cow.into_owned()
        }
    }
}

/// Read a file from disk using UTF-8 fast path with UTF-16 BOM and GB18030/GBK fallback.
pub fn read_text_auto_encoding(path: &Path) -> std::io::Result<String> {
    let bytes = fs::read(path)?;
    Ok(decode_text_bytes(bytes))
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
    let root_slash = normalize_slashes(&root_norm).trim_end_matches('/').to_string();
    walk_dir(&root_norm, &root_slash, "", 0, max_depth)
}

fn walk_dir(
    dir: &Path,
    dir_slash: &str,
    rel_prefix: &str,
    depth: usize,
    max_depth: usize,
) -> Result<Vec<TreeNode>> {
    if depth > max_depth {
        return Ok(Vec::new());
    }
    let mut dirs = Vec::new();
    let mut files = Vec::new();

    let Ok(read_dir) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    for entry in read_dir {
        let Ok(entry) = entry else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };

        let rel_path = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let abs_slash = if dir_slash.is_empty() {
            name.clone()
        } else {
            format!("{dir_slash}/{name}")
        };

        if file_type.is_dir() {
            if IGNORED_DIRS.contains(&name.as_str()) || name.starts_with("cmake-build-") {
                continue;
            }
            // Hide .emde/cache from tree, keep .emde visible if user wants workspace.json
            if rel_path == ".emde/cache" {
                continue;
            }
            let children =
                walk_dir(&path, &abs_slash, &rel_path, depth + 1, max_depth).unwrap_or_default();
            dirs.push(TreeNode {
                name,
                path: abs_slash,
                rel_path,
                is_dir: true,
                children,
            });
        } else if file_type.is_file() {
            files.push(TreeNode {
                name,
                path: abs_slash,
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
    Ok(read_text_auto_encoding(&full)?)
}

pub fn write_text_file(workspace_root: &Path, rel_or_abs: &str, content: &str) -> Result<()> {
    let full = resolve_within_workspace(workspace_root, rel_or_abs)?;
    atomic_write(&full, content.as_bytes())?;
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
    let root_canon = canonical_normalized(workspace_root);
    if paths_equal_norm(&target, &root_canon) {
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
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.trim())
        .map_err(|e| EmdeError::InvalidPath(format!("Invalid base64 image data: {e}")))?;
    save_workspace_asset_bytes(workspace_root, current_doc_path, ext, &bytes)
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
    atomic_write(&target, bytes)?;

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
    atomic_write(&target, bytes)?;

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
        assert!(delete_workspace_entry(dir.path(), ".").is_err());
    }

    #[test]
    fn normalizes_verbatim_and_unc_prefixes_and_decodes_gbk() {
        let unc = normalize_path(Path::new(r"\\?\UNC\fileserver\share\dir\..\file.md"));
        let unc_str = unc.to_string_lossy();
        assert!(
            unc_str.starts_with(r"\\fileserver\share") || unc_str.starts_with("//fileserver/share"),
            "unexpected UNC normalization: {unc_str}"
        );
        assert!(!unc_str.contains("UNC"));

        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode("// 中文注释\nint x = 1;\n");
        let decoded = decode_text_bytes(gbk_bytes.into_owned());
        assert!(decoded.contains("中文注释"));
        assert!(decoded.contains("int x = 1;"));
    }

    #[test]
    fn rejects_symlink_escape_for_existing_and_new_targets() {
        let ws = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let secret = outside.path().join("secret.txt");
        fs::write(&secret, "top-secret").unwrap();

        let link_dir = ws.path().join("escape_dir");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(outside.path(), &link_dir).is_ok();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(outside.path(), &link_dir).is_ok();

        if linked {
            assert!(resolve_within_workspace(ws.path(), "escape_dir/secret.txt").is_err());
            assert!(resolve_within_workspace(ws.path(), "escape_dir/new_file.md").is_err());
        }
    }
}
