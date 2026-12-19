use crate::workspace::ensure_emde_layout;
use crate::Result;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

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
    let path = workspace_root
        .join(".emde")
        .join("cache")
        .join("highlights.json");
    if !path.is_file() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(path)?;
    let store: HighlightsStore = serde_json::from_str(&raw).unwrap_or_default();
    Ok(store.documents.get(doc_key).cloned().unwrap_or_default())
}

pub fn save_highlights(
    workspace_root: &Path,
    doc_key: &str,
    entries: Vec<F8HighlightEntry>,
) -> Result<()> {
    let emde_dir = ensure_emde_layout(workspace_root)?;
    let path = emde_dir.join("cache").join("highlights.json");
    let mut store: HighlightsStore = if path.is_file() {
        let raw = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&raw).unwrap_or_default()
    } else {
        HighlightsStore::default()
    };

    if entries.is_empty() {
        store.documents.remove(doc_key);
    } else {
        store.documents.insert(doc_key.to_string(), entries);
    }

    let content = serde_json::to_string_pretty(&store)?;
    fs::write(path, content)?;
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
}
