//! Hardware engine crate (Phase 3+: hex/hexdiff, SVD register indexing, EDA netlists).

pub mod hex;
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

pub fn engine_status() -> HwEngineStatus {
    HwEngineStatus {
        svd_loaded: false,
        svd_count: 0,
        eda_loaded: false,
        phase: "phase3.2-svd",
    }
}
