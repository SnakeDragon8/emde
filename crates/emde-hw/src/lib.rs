//! Hardware engine crate (Phase 3–4: hex/hexdiff, SVD register indexing, memmap/calc, EDA netlists).

pub mod calc;
pub mod eda;
pub mod hex;
pub mod memmap;
pub mod svd;

pub use emde_core::workspace::Endianness;
use serde::{Deserialize, Serialize};

/// Tauri event name emitted when the Phase 3 hardware index (SVD / EDA) refreshes for an epoch.
pub const HW_INDEX_UPDATED_EVENT: &str = "emde:hw-index-updated";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HwEngineStatus {
    pub svd_loaded: bool,
    pub svd_count: usize,
    pub eda_loaded: bool,
    pub phase: &'static str,
}

/// Phase 3 reserved SVD index state stored inside `AppState` and gated by `workspace_epoch`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdIndexState {
    pub epoch: u64,
    pub loaded_paths: Vec<String>,
    pub peripheral_count: usize,
}

impl SvdIndexState {
    pub fn clear(&mut self) {
        self.epoch = 0;
        self.loaded_paths.clear();
        self.peripheral_count = 0;
    }
}

/// Event payload for `HW_INDEX_UPDATED_EVENT`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HwIndexUpdatedEvent {
    pub epoch: u64,
    pub svd_count: usize,
    pub peripheral_count: usize,
    pub eda_loaded: bool,
}

/// Decoupled struct field IR consumed by `emde-hw` byte-stream unpackers without coupling
/// `emde-hw` directly to `emde-code` or Tree-sitter.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructFieldIr {
    pub name: String,
    pub type_name: String,
    pub offset: usize,
    pub size: usize,
    pub align: usize,
    pub is_padding: bool,
    pub array_len: Option<usize>,
    pub bit_width: Option<usize>,
    pub bit_offset: Option<usize>,
}

/// Decoupled struct layout IR shared between `emde-code` layout analysis and `emde-hw` unpackers.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructLayoutIr {
    pub name: String,
    pub total_size: usize,
    pub alignment: usize,
    pub endian: Endianness,
    pub fields: Vec<StructFieldIr>,
}

/// Zero-allocation ASCII case-insensitive substring check where `needle_lower` is already ASCII lowercase.
#[inline]
pub(crate) fn contains_ascii_ci_bytes(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if needle_lower.len() > haystack.len() {
        return false;
    }
    let first = needle_lower[0];
    let limit = haystack.len() - needle_lower.len();
    for i in 0..=limit {
        if haystack[i].to_ascii_lowercase() == first
            && haystack[i + 1..i + needle_lower.len()]
                .iter()
                .zip(&needle_lower[1..])
                .all(|(a, b)| a.to_ascii_lowercase() == *b)
        {
            return true;
        }
    }
    false
}

/// Zero-allocation ASCII case-insensitive prefix check where `prefix_lower` is already ASCII lowercase.
#[inline]
pub(crate) fn starts_with_ascii_ci_bytes(haystack: &[u8], prefix_lower: &[u8]) -> bool {
    haystack.len() >= prefix_lower.len()
        && haystack[..prefix_lower.len()]
            .iter()
            .zip(prefix_lower)
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
}

pub fn engine_status() -> HwEngineStatus {
    HwEngineStatus {
        svd_loaded: false,
        svd_count: 0,
        eda_loaded: false,
        phase: "phase4-hw",
    }
}
