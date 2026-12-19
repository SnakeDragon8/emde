//! Hardware engine support crate.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HwEngineStatus {
    pub svd_loaded: bool,
    pub eda_loaded: bool,
    pub phase: &'static str,
}

pub fn engine_status() -> HwEngineStatus {
    HwEngineStatus {
        svd_loaded: false,
        eda_loaded: false,
        phase: "mvp-placeholder",
    }
}
