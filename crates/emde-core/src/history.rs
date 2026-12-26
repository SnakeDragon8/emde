use crate::workspace::ensure_emde_layout;
use crate::{EmdeError, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_SNAPSHOTS_PER_DOC: usize = 30;
static SNAPSHOT_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub doc_key: String,
    pub timestamp: String,
    pub reason: String, // "save" | "external" | "sync" | "manual"
    pub size_bytes: usize,
    pub line_count: usize,
    pub content_hash: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SnapshotDiskRecord {
    entry: HistoryEntry,
    content: String,
}

#[derive(Deserialize)]
struct SnapshotHeaderOnly {
    entry: HistoryEntry,
}

/// Fast-path reader for `HistoryEntry` metadata from a snapshot JSON file without reading
/// or parsing the full Markdown `content` body (which can be hundreds of KB).
/// Falls back to full JSON deserialization if the file layout is non-standard.
fn read_snapshot_entry_fast(path: &Path) -> Option<HistoryEntry> {
    if let Ok(mut file) = File::open(path) {
        let mut buf = [0u8; 4096];
        if let Ok(n) = file.read(&mut buf) {
            let slice = &buf[..n];
            let prefix = match std::str::from_utf8(slice) {
                Ok(s) => s,
                Err(e) => std::str::from_utf8(&slice[..e.valid_up_to()]).unwrap_or(""),
            };
            if let Some(after_key) = prefix.strip_prefix(r#"{"entry":"#) {
                let mut de = serde_json::Deserializer::from_str(after_key);
                if let Ok(entry) = HistoryEntry::deserialize(&mut de) {
                    return Some(entry);
                }
            }
        }
    }
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<SnapshotHeaderOnly>(&raw)
        .ok()
        .map(|rec| rec.entry)
}

fn doc_history_dir(workspace_root: &Path, doc_key: &str) -> Result<PathBuf> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let mut hasher = Sha256::new();
    hasher.update(doc_key.replace('\\', "/").as_bytes());
    let digest = hasher.finalize();
    let folder = format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5]
    );
    let dir = emde_dir.join("cache").join("history").join(folder);
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn hash_content(content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    let d = hasher.finalize();
    format!("{:02x}{:02x}{:02x}{:02x}", d[0], d[1], d[2], d[3])
}

/// Record a local history snapshot for `doc_key` under `.emde/cache/history/<doc_hash>/`.
/// Skips writing if the latest snapshot already has the exact same content hash.
pub fn record_snapshot(
    workspace_root: &Path,
    doc_key: &str,
    content: &str,
    reason: &str,
) -> Result<Option<HistoryEntry>> {
    let dir = doc_history_dir(workspace_root, doc_key)?;
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)?
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    files.sort();
    record_snapshot_in_dir(&dir, &mut files, doc_key, content, reason)
}

/// Record a pre-save -> post-save snapshot pair in a single directory scan (`read_dir` + `sort` once),
/// preserving exact history deduplication semantics while halving filesystem metadata overhead on save.
pub fn record_save_transition(
    workspace_root: &Path,
    doc_key: &str,
    previous: Option<&str>,
    current: &str,
) -> Result<()> {
    let dir = doc_history_dir(workspace_root, doc_key)?;
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)?
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    files.sort();

    if let Some(prev) = previous {
        if prev != current {
            let _ = record_snapshot_in_dir(&dir, &mut files, doc_key, prev, "save");
        }
    }
    let _ = record_snapshot_in_dir(&dir, &mut files, doc_key, current, "save");
    Ok(())
}

fn record_snapshot_in_dir(
    dir: &Path,
    files: &mut Vec<PathBuf>,
    doc_key: &str,
    content: &str,
    reason: &str,
) -> Result<Option<HistoryEntry>> {
    let content_hash = hash_content(content);

    // Check only the latest snapshot for deduplication (0 full-file reads on standard filenames!)
    if let Some(latest_path) = files.last() {
        let stem_hash_matches = latest_path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|stem| stem.rsplit_once('-'))
            .map(|(_, h)| h == content_hash);
        match stem_hash_matches {
            Some(true) => return Ok(None),
            Some(false) => {}
            None => {
                if let Some(entry) = read_snapshot_entry_fast(latest_path) {
                    if entry.content_hash == content_hash {
                        return Ok(None);
                    }
                }
            }
        }
    }

    let now = Utc::now();
    let seq = SNAPSHOT_SEQ.fetch_add(1, Ordering::Relaxed) % 10_000;
    let id = format!(
        "{}-{seq:04}-{}",
        now.format("%Y%m%dT%H%M%S%.3fZ"),
        content_hash
    );
    let preview = content
        .lines()
        .find(|l| !l.trim().is_empty() && l.trim() != "---")
        .unwrap_or("")
        .chars()
        .take(72)
        .collect::<String>();

    let entry = HistoryEntry {
        id: id.clone(),
        doc_key: doc_key.replace('\\', "/"),
        timestamp: now.to_rfc3339(),
        reason: reason.to_string(),
        size_bytes: content.len(),
        line_count: content.lines().count(),
        content_hash,
        preview,
    };

    let record = SnapshotDiskRecord {
        entry: entry.clone(),
        content: content.to_string(),
    };
    let file_path = dir.join(format!("{id}.json"));
    let tmp_path = dir.join(format!(".{id}.{}.tmp", std::process::id()));
    let payload = serde_json::to_string(&record)?;
    fs::write(&tmp_path, payload)?;
    fs::rename(&tmp_path, &file_path)?;

    // Prune oldest snapshots beyond cap without re-scanning the directory
    if !files.contains(&file_path) {
        files.push(file_path);
        files.sort();
    }
    if files.len() > MAX_SNAPSHOTS_PER_DOC {
        let to_remove = files.len() - MAX_SNAPSHOTS_PER_DOC;
        for old in &files[..to_remove] {
            let _ = fs::remove_file(old);
        }
        files.drain(..to_remove);
    }

    Ok(Some(entry))
}

/// List snapshots for `doc_key` sorted newest-first.
pub fn list_snapshots(workspace_root: &Path, doc_key: &str) -> Result<Vec<HistoryEntry>> {
    let dir = doc_history_dir(workspace_root, doc_key)?;
    let mut entries = Vec::new();

    for entry in fs::read_dir(&dir)? {
        let path = entry?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Some(meta) = read_snapshot_entry_fast(&path) {
            entries.push(meta);
        }
    }

    entries.sort_by(|a, b| b.id.cmp(&a.id));
    Ok(entries)
}

/// Read the full markdown content of a specific snapshot ID.
pub fn read_snapshot(workspace_root: &Path, doc_key: &str, snapshot_id: &str) -> Result<String> {
    if snapshot_id.contains('/') || snapshot_id.contains('\\') || snapshot_id.contains("..") {
        return Err(EmdeError::InvalidPath(snapshot_id.to_string()));
    }
    let dir = doc_history_dir(workspace_root, doc_key)?;
    let path = dir.join(format!("{snapshot_id}.json"));
    let raw = fs::read_to_string(&path)?;
    let rec: SnapshotDiskRecord = serde_json::from_str(&raw)?;
    Ok(rec.content)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn records_deduplicates_lists_and_reads_snapshots() {
        let dir = tempdir().unwrap();
        let e1 = record_snapshot(dir.path(), "docs/uart.md", "# V1\nhello\n", "save")
            .unwrap()
            .expect("first snapshot");
        // Identical content should be deduplicated
        let dup = record_snapshot(dir.path(), "docs/uart.md", "# V1\nhello\n", "save").unwrap();
        assert!(dup.is_none());

        std::thread::sleep(std::time::Duration::from_millis(5));
        let e2 = record_snapshot(dir.path(), "docs/uart.md", "# V2\nupdated\n", "external")
            .unwrap()
            .expect("second snapshot");

        let list = list_snapshots(dir.path(), "docs/uart.md").unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, e2.id);
        assert_eq!(list[1].id, e1.id);

        let restored = read_snapshot(dir.path(), "docs/uart.md", &e1.id).unwrap();
        assert_eq!(restored, "# V1\nhello\n");
    }

    #[test]
    fn fast_path_handles_utf8_boundary_at_4096_and_same_ms_monotonic_order() {
        let dir = tempdir().unwrap();
        // Record two distinct snapshots back-to-back with zero sleep
        let s1 = record_snapshot(dir.path(), "docs/cn.md", "# 版本1\n", "save")
            .unwrap()
            .expect("first snapshot");
        let long_cn = format!("# 标题\n{}", "电机控制算法说明。".repeat(400));
        let s2 = record_snapshot(dir.path(), "docs/cn.md", &long_cn, "save")
            .unwrap()
            .expect("second snapshot");
        assert!(s2.id > s1.id, "monotonic sequence must order same-ms snapshots: {} vs {}", s2.id, s1.id);

        let list = list_snapshots(dir.path(), "docs/cn.md").unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, s2.id);
        assert_eq!(list[1].id, s1.id);
    }
}
