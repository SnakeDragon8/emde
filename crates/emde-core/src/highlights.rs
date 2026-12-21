use crate::workspace::ensure_emde_layout;
use crate::Result;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

static HIGHLIGHTS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static HIGHLIGHTS_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn highlights_lock() -> &'static Mutex<()> {
    HIGHLIGHTS_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct F8HighlightEntry {
    pub term: String,
    pub color_index: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HighlightsStore {
    /// Map from relative doc path -> list of F8 highlight entries
    pub documents: BTreeMap<String, Vec<F8HighlightEntry>>,
}

pub fn load_highlights(workspace_root: &Path, doc_key: &str) -> Result<Vec<F8HighlightEntry>> {
    let _guard = highlights_lock().lock().unwrap_or_else(|e| e.into_inner());
    let path = workspace_root
        .join(".emde")
        .join("cache")
        .join("highlights.json");
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let store: HighlightsStore = serde_json::from_str(&raw)?;
    Ok(store.documents.get(doc_key).cloned().unwrap_or_default())
}

pub fn save_highlights(
    workspace_root: &Path,
    doc_key: &str,
    entries: Vec<F8HighlightEntry>,
) -> Result<()> {
    let _guard = highlights_lock().lock().unwrap_or_else(|e| e.into_inner());
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let cache_dir = emde_dir.join("cache");
    fs::create_dir_all(&cache_dir)?;
    let path = cache_dir.join("highlights.json");
    let mut store: HighlightsStore = if path.is_file() {
        let raw = fs::read_to_string(&path)?;
        if raw.trim().is_empty() {
            HighlightsStore::default()
        } else {
            // Never silently discard other documents' highlights on parse/corruption error.
            serde_json::from_str(&raw)?
        }
    } else {
        HighlightsStore::default()
    };

    if entries.is_empty() {
        store.documents.remove(doc_key);
    } else {
        store.documents.insert(doc_key.to_string(), entries);
    }

    let content = serde_json::to_string_pretty(&store)?;
    let seq = HIGHLIGHTS_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = cache_dir.join(format!(
        ".highlights.{}.{seq}.tmp",
        std::process::id()
    ));
    fs::write(&tmp_path, content)?;
    fs::rename(&tmp_path, &path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn persists_and_reloads_f8_highlights_in_cache() {
        let dir = tempdir().unwrap();
        let items = vec![
            F8HighlightEntry {
                term: "huart".to_string(),
                color_index: 0,
            },
            F8HighlightEntry {
                term: "DMA_Channel".to_string(),
                color_index: 2,
            },
        ];
        save_highlights(dir.path(), "docs/uart.md", items.clone()).unwrap();
        let loaded = load_highlights(dir.path(), "docs/uart.md").unwrap();
        assert_eq!(loaded, items);
    }

    #[test]
    fn preserves_other_docs_and_refuses_to_wipe_on_corrupt_json() {
        let dir = tempdir().unwrap();
        let a = vec![F8HighlightEntry {
            term: "TIM1".to_string(),
            color_index: 1,
        }];
        let b = vec![F8HighlightEntry {
            term: "ADC1".to_string(),
            color_index: 3,
        }];
        save_highlights(dir.path(), "docs/a.md", a.clone()).unwrap();
        save_highlights(dir.path(), "docs/b.md", b.clone()).unwrap();
        assert_eq!(load_highlights(dir.path(), "docs/a.md").unwrap(), a);
        assert_eq!(load_highlights(dir.path(), "docs/b.md").unwrap(), b);

        // Corrupt highlights.json -> save must return Err instead of silently wiping other docs
        let path = dir.path().join(".emde").join("cache").join("highlights.json");
        fs::write(&path, "{corrupt json").unwrap();
        assert!(save_highlights(dir.path(), "docs/c.md", a).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{corrupt json");
    }
}
