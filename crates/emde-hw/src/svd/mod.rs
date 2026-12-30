//! CMSIS-SVD `.svd` parser, persistent cache indexer, multi-chip registry, and sandboxed discovery.

mod codec;
pub mod reg;

use emde_core::fs::{
    atomic_write, canonical_normalized, normalize_slashes, path_starts_with_norm,
    relative_posix_path, resolve_within_roots,
};
use emde_core::workspace::WorkspaceConfig;
use crate::{contains_ascii_ci_bytes, starts_with_ascii_ci_bytes};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use svd_parser::svd::{
    Access, Cluster, Device, MaybeArray, Peripheral, Register, RegisterCluster, ValidateLevel,
};

const MAX_SVD_DISCOVERY_FILES: usize = 16;
const MAX_SVD_SCAN_DEPTH: usize = 6;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SvdAccess {
    ReadOnly,
    WriteOnly,
    ReadWrite,
    WriteOnce,
    ReadWriteOnce,
}

impl SvdAccess {
    pub fn short_label(self) -> &'static str {
        match self {
            Self::ReadOnly => "RO",
            Self::WriteOnly => "WO",
            Self::ReadWrite => "RW",
            Self::WriteOnce => "W1",
            Self::ReadWriteOnce => "RW1",
        }
    }

    fn from_svd(acc: Option<Access>) -> Self {
        match acc {
            Some(Access::ReadOnly) => Self::ReadOnly,
            Some(Access::WriteOnly) => Self::WriteOnly,
            Some(Access::WriteOnce) => Self::WriteOnce,
            Some(Access::ReadWriteOnce) => Self::ReadWriteOnce,
            _ => Self::ReadWrite,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdEnumValue {
    pub name: String,
    pub value: u64,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdField {
    pub name: String,
    pub bit_offset: u32,
    pub bit_width: u32,
    pub description: Option<String>,
    pub access: Option<SvdAccess>,
    pub enumerated_values: Vec<SvdEnumValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdRegister {
    pub name: String,
    pub peripheral: String,
    pub description: Option<String>,
    pub address_offset: u64,
    pub absolute_address: u64,
    pub size_bits: u32,
    pub reset_value: u64,
    pub access: SvdAccess,
    pub fields: Vec<SvdField>,
}

/// Relative register definition shared across `derivedFrom` peripherals via `Arc`.
/// Concrete `peripheral` name and `absolute_address = periph.base_address + address_offset`
/// are projected lazily on lookup (`SvdRegister`), avoiding 3–5× duplication on STM32 SVDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvdRegisterTemplate {
    pub name: String,
    pub description: Option<String>,
    pub address_offset: u64,
    pub size_bits: u32,
    pub reset_value: u64,
    pub access: SvdAccess,
    pub fields: Vec<SvdField>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvdPeripheral {
    pub name: String,
    pub group_name: Option<String>,
    pub description: Option<String>,
    pub base_address: u64,
    pub registers: Arc<Vec<SvdRegisterTemplate>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvdChipIndex {
    pub chip_name: String,
    pub description: Option<String>,
    pub cpu_name: Option<String>,
    pub peripherals: Vec<SvdPeripheral>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdRegisterSearchHit {
    pub chip_id: String,
    pub chip_name: String,
    pub peripheral: String,
    pub register_name: String,
    pub query: String,
    pub address_hex: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdChipSummary {
    pub id: String,
    pub chip_name: String,
    pub source_path: String,
    pub rel_path: String,
    pub peripheral_count: usize,
    pub register_count: usize,
    pub is_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdPeripheralSummary {
    pub name: String,
    pub group_name: Option<String>,
    pub base_address: String,
    pub register_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SvdLookupHit {
    pub chip_id: String,
    pub chip_name: String,
    pub peripheral: String,
    pub peripheral_base: u64,
    pub register: SvdRegister,
    pub address_hex: String,
    pub reset_hex: String,
    /// Register names belonging to the same peripheral so inspector clicks avoid fetching all ~3,000 chip registers.
    #[serde(default)]
    pub sibling_registers: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct LoadedSvdChip {
    pub id: String,
    pub source_path: String,
    pub rel_path: String,
    pub index: SvdChipIndex,
    /// `(PERIPH_UPPER, REG_UPPER) -> (periph_idx, reg_idx)`
    by_pair: HashMap<(String, String), (usize, usize)>,
    /// `PERIPH_UPPER_REG_UPPER -> (periph_idx, reg_idx)`
    by_flat: HashMap<String, (usize, usize)>,
    /// `absolute_address -> (periph_idx, reg_idx)`
    by_addr: HashMap<u64, (usize, usize)>,
}

impl LoadedSvdChip {
    pub fn from_index(id: String, source_path: String, rel_path: String, index: SvdChipIndex) -> Self {
        let mut by_pair = HashMap::new();
        let mut by_flat = HashMap::new();
        let mut by_addr = HashMap::new();

        for (pi, periph) in index.peripherals.iter().enumerate() {
            let pu = periph.name.to_ascii_uppercase();
            for (ri, reg) in periph.registers.iter().enumerate() {
                let ru = reg.name.to_ascii_uppercase();
                by_pair.insert((pu.clone(), ru.clone()), (pi, ri));
                by_flat.insert(format!("{pu}_{ru}"), (pi, ri));
                by_addr
                    .entry(periph.base_address + reg.address_offset)
                    .or_insert((pi, ri));
            }
        }

        Self {
            id,
            source_path,
            rel_path,
            index,
            by_pair,
            by_flat,
            by_addr,
        }
    }

    pub fn register_count(&self) -> usize {
        self.index.peripherals.iter().map(|p| p.registers.len()).sum()
    }

    fn hit_at(&self, pi: usize, ri: usize) -> SvdLookupHit {
        let p = &self.index.peripherals[pi];
        let r = &p.registers[ri];
        let absolute_address = p.base_address + r.address_offset;
        let register = SvdRegister {
            name: r.name.clone(),
            peripheral: p.name.clone(),
            description: r.description.clone(),
            address_offset: r.address_offset,
            absolute_address,
            size_bits: r.size_bits,
            reset_value: r.reset_value,
            access: r.access,
            fields: r.fields.clone(),
        };
        SvdLookupHit {
            chip_id: self.id.clone(),
            chip_name: self.index.chip_name.clone(),
            peripheral: p.name.clone(),
            peripheral_base: p.base_address,
            register,
            address_hex: format!("0x{absolute_address:08X}"),
            reset_hex: format_reg_hex(r.reset_value, r.size_bits),
            sibling_registers: p.registers.iter().map(|reg| reg.name.clone()).collect(),
        }
    }

    pub fn lookup_pair(&self, periph: &str, reg: &str) -> Option<SvdLookupHit> {
        let key = (periph.to_ascii_uppercase(), reg.to_ascii_uppercase());
        self.by_pair.get(&key).map(|&(pi, ri)| self.hit_at(pi, ri))
    }

    pub fn lookup_flat(&self, name: &str) -> Option<SvdLookupHit> {
        let upper = name.to_ascii_uppercase();
        self.by_flat.get(&upper).map(|&(pi, ri)| self.hit_at(pi, ri))
    }

    pub fn lookup_address(&self, addr: u64) -> Option<SvdLookupHit> {
        self.by_addr.get(&addr).map(|&(pi, ri)| self.hit_at(pi, ri))
    }
}

pub fn format_reg_hex(value: u64, size_bits: u32) -> String {
    let nibbles = size_bits.clamp(8, 64).div_ceil(4) as usize;
    format!("0x{value:0nibbles$X}")
}

#[derive(Debug, Clone)]
pub struct DiscoveredSvdEntry {
    pub id: String,
    pub chip_name_hint: String,
    pub source_path: String,
    pub rel_path: String,
    pub path: PathBuf,
}

impl DiscoveredSvdEntry {
    pub fn from_path(path: &Path, workspace_root: Option<&Path>) -> Self {
        let canon = canonical_normalized(path);
        let source_path = normalize_slashes(&canon);
        let rel_path = match workspace_root {
            Some(ws) => relative_posix_path(ws, &canon),
            None => canon
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&source_path)
                .to_string(),
        };
        let chip_name_hint = canon
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&rel_path)
            .to_string();
        let id = cache_key_for_path(&canon);
        Self {
            id,
            chip_name_hint,
            source_path,
            rel_path,
            path: canon,
        }
    }

    pub fn matches_hint(&self, hint: &str) -> bool {
        let lower = hint.trim().to_ascii_lowercase();
        if lower.is_empty() || lower == "auto" {
            return false;
        }
        self.id.to_ascii_lowercase() == lower
            || self.chip_name_hint.to_ascii_lowercase() == lower
            || self.rel_path.to_ascii_lowercase().ends_with(&lower)
            || self.source_path.to_ascii_lowercase().ends_with(&lower)
    }
}

#[derive(Debug, Default)]
pub struct SvdRegistry {
    pub epoch: u64,
    pub chips: Vec<LoadedSvdChip>,
    pub active_chip_id: Option<String>,
    /// Epoch for which workspace `.svd` discovery (including negative cache of 0 files) completed.
    pub discovered_epoch: Option<u64>,
    /// Discovered `.svd` paths for `discovered_epoch` (loaded lazily on demand).
    pub discovered: Vec<DiscoveredSvdEntry>,
    /// Normalized extra `# svd:` / `svdPaths` hints already merged into `discovered`.
    pub discovered_hints: HashSet<String>,
}

impl SvdRegistry {
    pub fn clear(&mut self) {
        self.epoch = 0;
        self.chips.clear();
        self.active_chip_id = None;
        self.discovered_epoch = None;
        self.discovered.clear();
        self.discovered_hints.clear();
    }

    pub fn is_empty(&self) -> bool {
        self.chips.is_empty()
    }

    pub fn is_discovered_for(&self, epoch: u64, extra_hints: &[String]) -> bool {
        self.epoch == epoch
            && self.discovered_epoch == Some(epoch)
            && extra_hints.iter().all(|h| {
                let norm = h.trim().to_ascii_lowercase();
                norm.is_empty() || norm == "auto" || self.discovered_hints.contains(&norm)
            })
    }

    pub fn record_discovered(
        &mut self,
        epoch: u64,
        paths: Vec<PathBuf>,
        extra_hints: &[String],
        workspace_root: Option<&Path>,
    ) {
        if self.epoch != epoch {
            self.clear();
            self.epoch = epoch;
        }
        self.discovered_epoch = Some(epoch);
        for h in extra_hints {
            let norm = h.trim().to_ascii_lowercase();
            if !norm.is_empty() && norm != "auto" {
                self.discovered_hints.insert(norm);
            }
        }
        for p in paths {
            let entry = DiscoveredSvdEntry::from_path(&p, workspace_root);
            if !self
                .discovered
                .iter()
                .any(|e| e.source_path.eq_ignore_ascii_case(&entry.source_path))
            {
                self.discovered.push(entry);
            }
        }
    }

    pub fn chip_loaded_for_path(&self, path: &Path) -> bool {
        let norm = normalize_slashes(&canonical_normalized(path));
        self.chips
            .iter()
            .any(|c| c.source_path.eq_ignore_ascii_case(&norm))
    }

    pub fn find_loaded_chip_matching(&self, hint: &str) -> bool {
        let lower = hint.trim().to_ascii_lowercase();
        if lower.is_empty() || lower == "auto" {
            return !self.chips.is_empty();
        }
        self.chips.iter().any(|c| {
            c.id.to_ascii_lowercase() == lower
                || c.index.chip_name.to_ascii_lowercase() == lower
                || c.rel_path.to_ascii_lowercase().ends_with(&lower)
                || c.source_path.to_ascii_lowercase().ends_with(&lower)
        })
    }

    /// Return the single discovered-but-unloaded `.svd` path to load lazily:
    /// - If `hint` is provided, returns a matching unloaded discovered entry.
    /// - If `hint` is `None` and no chip is loaded yet, returns the first discovered entry.
    pub fn find_unloaded_discovered_path(&self, hint: Option<&str>) -> Option<PathBuf> {
        if let Some(h) = hint
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
        {
            if self.find_loaded_chip_matching(h) {
                return None;
            }
            return self
                .discovered
                .iter()
                .find(|e| {
                    e.matches_hint(h)
                        && !self
                            .chips
                            .iter()
                            .any(|c| c.source_path.eq_ignore_ascii_case(&e.source_path))
                })
                .map(|e| e.path.clone());
        }
        if self.chips.is_empty() {
            return self.discovered.first().map(|e| e.path.clone());
        }
        None
    }

    pub fn peripheral_count(&self) -> usize {
        self.chips.iter().map(|c| c.index.peripherals.len()).sum()
    }

    pub fn loaded_paths(&self) -> Vec<String> {
        self.chips.iter().map(|c| c.source_path.clone()).collect()
    }

    pub fn upsert_chip(&mut self, chip: LoadedSvdChip, make_active: bool) {
        let id = chip.id.clone();
        if let Some(pos) = self.chips.iter().position(|c| c.id == id) {
            self.chips[pos] = chip;
            if make_active {
                self.active_chip_id = Some(id);
            }
            return;
        }
        self.chips.push(chip);
        if self.active_chip_id.is_none() || make_active {
            self.active_chip_id = Some(id);
        }
    }

    pub fn set_active_chip(&mut self, chip_id_or_name: &str) -> bool {
        let needle = chip_id_or_name.trim().to_ascii_lowercase();
        if let Some(found) = self.chips.iter().find(|c| {
            c.id.to_ascii_lowercase() == needle
                || c.index.chip_name.to_ascii_lowercase() == needle
                || c.rel_path.to_ascii_lowercase().ends_with(&needle)
        }) {
            self.active_chip_id = Some(found.id.clone());
            true
        } else {
            false
        }
    }

    pub fn summaries(&self) -> Vec<SvdChipSummary> {
        let mut out: Vec<SvdChipSummary> = self
            .chips
            .iter()
            .map(|c| SvdChipSummary {
                id: c.id.clone(),
                chip_name: c.index.chip_name.clone(),
                source_path: c.source_path.clone(),
                rel_path: c.rel_path.clone(),
                peripheral_count: c.index.peripherals.len(),
                register_count: c.register_count(),
                is_active: self.active_chip_id.as_deref() == Some(c.id.as_str()),
            })
            .collect();
        for disc in &self.discovered {
            if !self
                .chips
                .iter()
                .any(|c| c.source_path.eq_ignore_ascii_case(&disc.source_path))
            {
                out.push(SvdChipSummary {
                    id: disc.id.clone(),
                    chip_name: disc.chip_name_hint.clone(),
                    source_path: disc.source_path.clone(),
                    rel_path: disc.rel_path.clone(),
                    peripheral_count: 0,
                    register_count: 0,
                    is_active: false,
                });
            }
        }
        out
    }

    pub fn list_peripherals(&self, chip_hint: Option<&str>) -> Vec<SvdPeripheralSummary> {
        let Some(chip) = self.ordered_chips(chip_hint).into_iter().next() else {
            return Vec::new();
        };
        chip.index
            .peripherals
            .iter()
            .map(|p| SvdPeripheralSummary {
                name: p.name.clone(),
                group_name: p.group_name.clone(),
                base_address: format!("0x{:08X}", p.base_address),
                register_names: p.registers.iter().map(|r| r.name.clone()).collect(),
            })
            .collect()
    }

    pub fn search_registers(&self, query: &str, limit: usize) -> Vec<SvdRegisterSearchHit> {
        let tokens: Vec<String> = query
            .trim()
            .to_ascii_lowercase()
            .split(|c: char| c.is_whitespace() || matches!(c, '-' | '>' | '.' | '_'))
            .filter(|t| !t.is_empty())
            .map(ToString::to_string)
            .collect();
        let max_items = limit.clamp(1, 200);
        let mut exact = Vec::new();
        let mut rest = Vec::new();

        for chip in self.ordered_chips(None) {
            for periph in &chip.index.peripherals {
                for reg in periph.registers.iter() {
                    if !tokens.is_empty() {
                        let desc = reg.description.as_deref().unwrap_or("");
                        let all_match = tokens.iter().all(|t| {
                            let tb = t.as_bytes();
                            contains_ascii_ci_bytes(periph.name.as_bytes(), tb)
                                || contains_ascii_ci_bytes(reg.name.as_bytes(), tb)
                                || contains_ascii_ci_bytes(desc.as_bytes(), tb)
                        });
                        if !all_match {
                            continue;
                        }
                    }
                    let abs_addr = periph.base_address.saturating_add(reg.address_offset);
                    let hit = SvdRegisterSearchHit {
                        chip_id: chip.id.clone(),
                        chip_name: chip.index.chip_name.clone(),
                        peripheral: periph.name.clone(),
                        register_name: reg.name.clone(),
                        query: format!("{}->{}", periph.name, reg.name),
                        address_hex: format!("0x{abs_addr:08X}"),
                        description: reg.description.clone(),
                    };
                    if tokens.first().is_some_and(|t| {
                        let tb = t.as_bytes();
                        starts_with_ascii_ci_bytes(periph.name.as_bytes(), tb)
                            || starts_with_ascii_ci_bytes(reg.name.as_bytes(), tb)
                    }) {
                        exact.push(hit);
                    } else {
                        rest.push(hit);
                    }
                    if exact.len() >= max_items {
                        return exact;
                    }
                }
            }
        }
        exact.extend(rest);
        exact.truncate(max_items);
        exact
    }

    fn ordered_chips(&self, chip_hint: Option<&str>) -> Vec<&LoadedSvdChip> {
        let mut out: Vec<&LoadedSvdChip> = Vec::with_capacity(self.chips.len());
        if let Some(hint) = chip_hint.map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto")) {
            let lower = hint.to_ascii_lowercase();
            for c in &self.chips {
                if c.id.to_ascii_lowercase() == lower
                    || c.index.chip_name.to_ascii_lowercase() == lower
                    || c.rel_path.to_ascii_lowercase().ends_with(&lower)
                    || c.source_path.to_ascii_lowercase().ends_with(&lower)
                {
                    out.push(c);
                }
            }
        }
        if let Some(ref active_id) = self.active_chip_id {
            if let Some(active) = self.chips.iter().find(|c| &c.id == active_id) {
                if !out.iter().any(|x| x.id == active.id) {
                    out.push(active);
                }
            }
        }
        for c in &self.chips {
            if !out.iter().any(|x| x.id == c.id) {
                out.push(c);
            }
        }
        out
    }

    /// Look up a register expression (`USART1->CR1`, `TIM1.BDTR`, `USART1_CR1`, or hex address `0x4001100C`).
    pub fn lookup(&self, query: &str, chip_hint: Option<&str>) -> Option<SvdLookupHit> {
        let cleaned = query.trim().trim_matches(|c: char| matches!(c, '(' | ')' | ';'));
        if cleaned.is_empty() {
            return None;
        }
        let ordered = self.ordered_chips(chip_hint);
        if ordered.is_empty() {
            return None;
        }

        // Address lookup (`0x4001100C`)
        if let Some(hex) = cleaned.strip_prefix("0x").or_else(|| cleaned.strip_prefix("0X")) {
            if let Ok(addr) = u64::from_str_radix(hex.replace('_', "").as_str(), 16) {
                for chip in &ordered {
                    if let Some(hit) = chip.lookup_address(addr) {
                        return Some(hit);
                    }
                }
            }
        }

        // `PERIPH->REG` or `PERIPH.REG`
        if let Some((lhs, rhs)) = cleaned
            .rsplit_once("->")
            .or_else(|| cleaned.rsplit_once('.'))
        {
            let periph = lhs
                .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or("")
                .trim();
            let reg = rhs
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or("")
                .trim();
            if !periph.is_empty() && !reg.is_empty() {
                for chip in &ordered {
                    if let Some(hit) = chip.lookup_pair(periph, reg) {
                        return Some(hit);
                    }
                }
            }
        }

        // Flat macro style `USART1_CR1` or `TIM1_BDTR`
        for chip in &ordered {
            if let Some(hit) = chip.lookup_flat(cleaned) {
                return Some(hit);
            }
        }

        None
    }
}

fn clean_desc(desc: Option<&str>) -> Option<String> {
    let raw = desc?.trim();
    if raw.is_empty() {
        return None;
    }
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(collapsed)
}

fn expand_dim_names(template: &str, dim: u32, dim_index: Option<&[String]>) -> Vec<String> {
    let mut out = Vec::with_capacity(dim as usize);
    for i in 0..dim as usize {
        let suffix = dim_index
            .and_then(|arr| arr.get(i))
            .cloned()
            .unwrap_or_else(|| i.to_string());
        if template.contains("%s") {
            out.push(template.replace("%s", &suffix));
        } else if template.contains("[%s]") {
            out.push(template.replace("[%s]", &suffix));
        } else {
            out.push(format!("{template}{suffix}"));
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn parse_register_list(
    default_size: u32,
    default_reset: u64,
    default_access: SvdAccess,
    clusters: &[RegisterCluster],
    prefix: &str,
    offset_base: u64,
    out: &mut Vec<SvdRegisterTemplate>,
) {
    for item in clusters {
        match item {
            RegisterCluster::Register(reg_arr) => {
                extract_register(
                    default_size,
                    default_reset,
                    default_access,
                    reg_arr,
                    prefix,
                    offset_base,
                    out,
                );
            }
            RegisterCluster::Cluster(cluster_arr) => {
                extract_cluster(
                    default_size,
                    default_reset,
                    default_access,
                    cluster_arr,
                    prefix,
                    offset_base,
                    out,
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn extract_cluster(
    default_size: u32,
    default_reset: u64,
    default_access: SvdAccess,
    cluster: &Cluster,
    prefix: &str,
    offset_base: u64,
    out: &mut Vec<SvdRegisterTemplate>,
) {
    match cluster {
        MaybeArray::Single(info) => {
            let next_prefix = if prefix.is_empty() {
                info.name.clone()
            } else {
                format!("{prefix}_{}", info.name)
            };
            parse_register_list(
                info.default_register_properties.size.unwrap_or(default_size),
                info.default_register_properties
                    .reset_value
                    .unwrap_or(default_reset),
                info.default_register_properties
                    .access
                    .map(|a| SvdAccess::from_svd(Some(a)))
                    .unwrap_or(default_access),
                &info.children,
                &next_prefix,
                offset_base + u64::from(info.address_offset),
                out,
            );
        }
        MaybeArray::Array(info, dim_elem) => {
            let names = expand_dim_names(&info.name, dim_elem.dim, dim_elem.dim_index.as_deref());
            for (idx, cname) in names.into_iter().enumerate() {
                let next_prefix = if prefix.is_empty() {
                    cname
                } else {
                    format!("{prefix}_{cname}")
                };
                let off = offset_base
                    + u64::from(info.address_offset)
                    + (idx as u64) * u64::from(dim_elem.dim_increment);
                parse_register_list(
                    info.default_register_properties.size.unwrap_or(default_size),
                    info.default_register_properties
                        .reset_value
                        .unwrap_or(default_reset),
                    info.default_register_properties
                        .access
                        .map(|a| SvdAccess::from_svd(Some(a)))
                        .unwrap_or(default_access),
                    &info.children,
                    &next_prefix,
                    off,
                    out,
                );
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn extract_register(
    default_size: u32,
    default_reset: u64,
    default_access: SvdAccess,
    reg: &Register,
    prefix: &str,
    offset_base: u64,
    out: &mut Vec<SvdRegisterTemplate>,
) {
    let build_fields = |info: &svd_parser::svd::RegisterInfo| -> Vec<SvdField> {
        let mut fields = Vec::new();
        for f_arr in info.fields() {
            match f_arr {
                MaybeArray::Single(f) => {
                    fields.push(convert_field(&f.name, f.bit_offset(), f.bit_width(), f));
                }
                MaybeArray::Array(f, dim) => {
                    let names = expand_dim_names(&f.name, dim.dim, dim.dim_index.as_deref());
                    for (idx, fname) in names.into_iter().enumerate() {
                        let bit_off = f.bit_offset() + (idx as u32) * dim.dim_increment;
                        fields.push(convert_field(&fname, bit_off, f.bit_width(), f));
                    }
                }
            }
        }
        fields.sort_by_key(|a| std::cmp::Reverse(a.bit_offset));
        fields
    };

    match reg {
        MaybeArray::Single(info) => {
            let size_bits = info.properties.size.unwrap_or(default_size);
            let reset_value = info.properties.reset_value.unwrap_or(default_reset);
            let access = info
                .properties
                .access
                .map(|a| SvdAccess::from_svd(Some(a)))
                .unwrap_or(default_access);
            let full_name = if prefix.is_empty() {
                info.name.clone()
            } else {
                format!("{prefix}_{}", info.name)
            };
            let address_offset = offset_base + u64::from(info.address_offset);
            out.push(SvdRegisterTemplate {
                name: full_name,
                description: clean_desc(info.description.as_deref()),
                address_offset,
                size_bits,
                reset_value,
                access,
                fields: build_fields(info),
            });
        }
        MaybeArray::Array(info, dim) => {
            let names = expand_dim_names(&info.name, dim.dim, dim.dim_index.as_deref());
            let size_bits = info.properties.size.unwrap_or(default_size);
            let reset_value = info.properties.reset_value.unwrap_or(default_reset);
            let access = info
                .properties
                .access
                .map(|a| SvdAccess::from_svd(Some(a)))
                .unwrap_or(default_access);
            let base_fields = build_fields(info);
            for (idx, rname) in names.into_iter().enumerate() {
                let full_name = if prefix.is_empty() {
                    rname
                } else {
                    format!("{prefix}_{rname}")
                };
                let address_offset = offset_base
                    + u64::from(info.address_offset)
                    + (idx as u64) * u64::from(dim.dim_increment);
                out.push(SvdRegisterTemplate {
                    name: full_name,
                    description: clean_desc(info.description.as_deref()),
                    address_offset,
                    size_bits,
                    reset_value,
                    access,
                    fields: base_fields.clone(),
                });
            }
        }
    }
}

fn convert_field(
    name: &str,
    bit_offset: u32,
    bit_width: u32,
    f: &svd_parser::svd::FieldInfo,
) -> SvdField {
    let mut enums = Vec::new();
    for ev_group in &f.enumerated_values {
        for ev in &ev_group.values {
            if let Some(val) = ev.value {
                enums.push(SvdEnumValue {
                    name: ev.name.clone(),
                    value: val,
                    description: clean_desc(ev.description.as_deref()),
                });
            }
        }
    }
    enums.sort_by_key(|e| e.value);
    enums.dedup_by_key(|e| e.value);

    SvdField {
        name: name.to_string(),
        bit_offset,
        bit_width,
        description: clean_desc(f.description.as_deref()),
        access: f.access.map(|a| SvdAccess::from_svd(Some(a))),
        enumerated_values: enums,
    }
}

/// Parse an SVD XML string into a normalized `SvdChipIndex` (resolving `derivedFrom` peripherals).
pub fn parse_svd_xml(xml: &str) -> Result<SvdChipIndex, String> {
    let cfg = svd_parser::Config::default().validate_level(ValidateLevel::Disabled);
    let device: Device =
        svd_parser::parse_with_config(xml, &cfg).map_err(|e| format!("解析 SVD XML 失败：{e}"))?;

    let dev_size = device.default_register_properties.size.unwrap_or(32);
    let dev_reset = device.default_register_properties.reset_value.unwrap_or(0);
    let dev_access = SvdAccess::from_svd(device.default_register_properties.access);

    // Index raw peripherals by name for `derivedFrom` lookup
    let mut raw_by_name: HashMap<String, &svd_parser::svd::PeripheralInfo> = HashMap::new();
    for p in &device.peripherals {
        let info = match p {
            Peripheral::Single(i) | Peripheral::Array(i, _) => i,
        };
        raw_by_name.insert(info.name.clone(), info);
    }

    // Cache parsed base register templates by peripheral name so `derivedFrom` instances
    // (e.g. STM32 `GPIOA..K`, `TIM2..14`) share one `Arc<Vec<SvdRegisterTemplate>>` with zero duplication.
    let mut parsed_templates: HashMap<String, Arc<Vec<SvdRegisterTemplate>>> = HashMap::new();
    let parse_raw_template = |info: &svd_parser::svd::PeripheralInfo| -> Arc<Vec<SvdRegisterTemplate>> {
        let p_size = info.default_register_properties.size.unwrap_or(dev_size);
        let p_reset = info
            .default_register_properties
            .reset_value
            .unwrap_or(dev_reset);
        let p_access = info
            .default_register_properties
            .access
            .map(|a| SvdAccess::from_svd(Some(a)))
            .unwrap_or(dev_access);
        let mut regs = Vec::new();
        if let Some(ref own_regs) = info.registers {
            parse_register_list(p_size, p_reset, p_access, own_regs, "", 0, &mut regs);
        }
        regs.sort_by_key(|r| r.address_offset);
        Arc::new(regs)
    };

    let mut peripherals = Vec::with_capacity(device.peripherals.len());

    for p in &device.peripherals {
        let instances: Vec<(String, u64, &svd_parser::svd::PeripheralInfo)> = match p {
            Peripheral::Single(info) => vec![(info.name.clone(), info.base_address, info)],
            Peripheral::Array(info, dim) => {
                let names = expand_dim_names(&info.name, dim.dim, dim.dim_index.as_deref());
                names
                    .into_iter()
                    .enumerate()
                    .map(|(idx, n)| {
                        (
                            n,
                            info.base_address + (idx as u64) * u64::from(dim.dim_increment),
                            info,
                        )
                    })
                    .collect()
            }
        };

        // Array peripherals (e.g. `GPIO%s`) also share one single template Arc across all elements
        let mut array_shared_tpl: Option<Arc<Vec<SvdRegisterTemplate>>> = None;

        for (pname, base_addr, info) in instances {
            let parent_name = info.derived_from.as_deref();
            let parent = parent_name.and_then(|src| raw_by_name.get(src).copied());

            let registers: Arc<Vec<SvdRegisterTemplate>> = if let Some(ref tpl) = array_shared_tpl {
                Arc::clone(tpl)
            } else {
                let can_share_parent = parent_name.is_some()
                    && info.registers.is_none()
                    && info.default_register_properties.size.is_none()
                    && info.default_register_properties.reset_value.is_none()
                    && info.default_register_properties.access.is_none();

                let built = if can_share_parent {
                    let par_name = parent_name.unwrap();
                    if let Some(existing) = parsed_templates.get(par_name) {
                        Arc::clone(existing)
                    } else if let Some(par) = parent {
                        let tpl = parse_raw_template(par);
                        parsed_templates.insert(par_name.to_string(), Arc::clone(&tpl));
                        tpl
                    } else {
                        Arc::new(Vec::new())
                    }
                } else if parent.is_none() {
                    if let Some(existing) = parsed_templates.get(&info.name) {
                        Arc::clone(existing)
                    } else {
                        let tpl = parse_raw_template(info);
                        parsed_templates.insert(info.name.clone(), Arc::clone(&tpl));
                        tpl
                    }
                } else {
                    let p_size = info
                        .default_register_properties
                        .size
                        .or_else(|| parent.and_then(|par| par.default_register_properties.size))
                        .unwrap_or(dev_size);
                    let p_reset = info
                        .default_register_properties
                        .reset_value
                        .or_else(|| {
                            parent.and_then(|par| par.default_register_properties.reset_value)
                        })
                        .unwrap_or(dev_reset);
                    let p_access = info
                        .default_register_properties
                        .access
                        .or_else(|| parent.and_then(|par| par.default_register_properties.access))
                        .map(|a| SvdAccess::from_svd(Some(a)))
                        .unwrap_or(dev_access);
                    let mut regs = Vec::new();
                    if let Some(par) = parent {
                        if let Some(ref par_regs) = par.registers {
                            parse_register_list(p_size, p_reset, p_access, par_regs, "", 0, &mut regs);
                        }
                    }
                    if let Some(ref own_regs) = info.registers {
                        parse_register_list(p_size, p_reset, p_access, own_regs, "", 0, &mut regs);
                    }
                    regs.sort_by_key(|r| r.address_offset);
                    let tpl = Arc::new(regs);
                    parsed_templates.insert(pname.clone(), Arc::clone(&tpl));
                    tpl
                };
                array_shared_tpl = Some(Arc::clone(&built));
                built
            };

            peripherals.push(SvdPeripheral {
                name: pname,
                group_name: info
                    .group_name
                    .clone()
                    .or_else(|| parent.and_then(|par| par.group_name.clone())),
                description: clean_desc(
                    info.description
                        .as_deref()
                        .or_else(|| parent.and_then(|par| par.description.as_deref())),
                ),
                base_address: base_addr,
                registers,
            });
        }
    }

    peripherals.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(SvdChipIndex {
        chip_name: device.name,
        description: clean_desc(Some(device.description.as_str())),
        cpu_name: device.cpu.map(|c| c.name),
        peripherals,
    })
}

fn cache_key_for_path(path: &Path) -> String {
    let norm = normalize_slashes(path).to_ascii_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    digest[..12].to_string()
}

fn file_mtime_nanos_and_size(path: &Path) -> Option<(u128, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((mtime, meta.len()))
}

/// Load a `.svd` file using `.emde/cache/svd_<hash>.bin` when fresh, or parse & atomically cache.
pub fn load_svd_file_cached(
    svd_path: &Path,
    cache_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Result<LoadedSvdChip, String> {
    let canon = canonical_normalized(svd_path);
    let source_path = normalize_slashes(&canon);
    let rel_path = match workspace_root {
        Some(ws) => relative_posix_path(ws, &canon),
        None => canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&source_path)
            .to_string(),
    };
    let id = cache_key_for_path(&canon);
    let sig = file_mtime_nanos_and_size(&canon);

    let cache_file = cache_dir.map(|d| d.join(format!("svd_{id}.bin")));
    if let (Some(cf), Some((mtime, size))) = (cache_file.as_ref(), sig) {
        if cf.is_file() {
            if let Ok(raw) = fs::read(cf) {
                if let Some(chip) = codec::decode_svd_cache(&raw, mtime, size) {
                    return Ok(LoadedSvdChip::from_index(id, source_path, rel_path, chip));
                }
            }
        }
    }

    let xml = emde_core::fs::read_text_auto_encoding(&canon)
        .map_err(|e| format!("读取 SVD 文件失败（{rel_path}）：{e}"))?;
    let index = parse_svd_xml(&xml)?;

    if let (Some(cf), Some((mtime, size))) = (cache_file.as_ref(), sig) {
        if let Some(parent) = cf.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let encoded = codec::encode_svd_cache(mtime, size, &index);
        let _ = atomic_write(cf, &encoded);
    }

    Ok(LoadedSvdChip::from_index(id, source_path, rel_path, index))
}

fn scan_dir_for_svd(
    dir: &Path,
    depth: usize,
    allowed_roots: &[&Path],
    seen: &mut HashSet<String>,
    out: &mut Vec<PathBuf>,
) {
    if depth > MAX_SVD_SCAN_DEPTH || out.len() >= MAX_SVD_DISCOVERY_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_SVD_DISCOVERY_FILES {
            break;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if matches!(
                name_s.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".emde"
            ) {
                continue;
            }
            scan_dir_for_svd(&path, depth + 1, allowed_roots, seen, out);
        } else if ft.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("svd"))
        {
            if let Some(safe) = resolve_within_roots(allowed_roots, &path) {
                let key = normalize_slashes(&safe).to_ascii_lowercase();
                if seen.insert(key) {
                    out.push(safe);
                }
            }
        }
    }
}

/// Strictly sandboxed `.svd` file discovery within `workspace_root`, `project_root`,
/// and configured `hardware.svdPaths` (never scans host global directories like `C:\Keil_v5`).
pub fn discover_svd_files(
    ws_root: Option<&Path>,
    project_root: Option<&Path>,
    config: &WorkspaceConfig,
    allowed_roots: &[PathBuf],
    extra_hints: &[String],
) -> Vec<PathBuf> {
    let root_refs: Vec<&Path> = allowed_roots.iter().map(PathBuf::as_path).collect();
    let mut seen = HashSet::new();
    let mut found = Vec::new();

    let mut try_push = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let p = Path::new(trimmed);
        let mut cands = Vec::new();
        if p.is_absolute() {
            cands.push(p.to_path_buf());
        } else {
            if let Some(ws) = ws_root {
                cands.push(ws.join(p));
            }
            if let Some(proj) = project_root {
                cands.push(proj.join(p));
            }
        }
        for c in cands {
            if let Some(safe) = resolve_within_roots(&root_refs, &c) {
                if safe.is_file() {
                    let key = normalize_slashes(&safe).to_ascii_lowercase();
                    if seen.insert(key) {
                        found.push(safe);
                    }
                    break;
                }
            }
        }
    };

    for hint in extra_hints {
        try_push(hint);
    }
    if let Some(ref hw) = config.hardware {
        for p in &hw.svd_paths {
            try_push(p);
        }
    }

    // Only auto-scan workspace/projectRoot if no explicit SVD paths were configured & found
    if found.is_empty() {
        if let Some(proj) = project_root {
            scan_dir_for_svd(proj, 0, &root_refs, &mut seen, &mut found);
        }
        if let Some(ws) = ws_root {
            let skip_ws = project_root
                .is_some_and(|p| path_starts_with_norm(&canonical_normalized(ws), &canonical_normalized(p)));
            if !skip_ws {
                scan_dir_for_svd(ws, 0, &root_refs, &mut seen, &mut found);
            }
        }
    }

    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    const MINI_SVD: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<device schemaVersion="1.1">
  <name>STM32F407_MINI</name>
  <description>Minimal STM32F407 test SVD</description>
  <peripherals>
    <peripheral>
      <name>USART1</name>
      <groupName>USART</groupName>
      <baseAddress>0x40011000</baseAddress>
      <registers>
        <register>
          <name>CR1</name>
          <description>Control register 1</description>
          <addressOffset>0x0C</addressOffset>
          <size>32</size>
          <resetValue>0x00000000</resetValue>
          <fields>
            <field>
              <name>UE</name>
              <description>USART enable</description>
              <bitOffset>13</bitOffset>
              <bitWidth>1</bitWidth>
              <enumeratedValues>
                <enumeratedValue><name>Disabled</name><value>0</value></enumeratedValue>
                <enumeratedValue><name>Enabled</name><value>1</value></enumeratedValue>
              </enumeratedValues>
            </field>
            <field>
              <name>TE</name>
              <description>Transmitter enable</description>
              <bitOffset>3</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
            <field>
              <name>RE</name>
              <description>Receiver enable</description>
              <bitOffset>2</bitOffset>
              <bitWidth>1</bitWidth>
            </field>
          </fields>
        </register>
      </registers>
    </peripheral>
    <peripheral derivedFrom="USART1">
      <name>USART2</name>
      <baseAddress>0x40004400</baseAddress>
    </peripheral>
  </peripherals>
</device>"#;

    #[test]
    fn parses_svd_with_derived_from_and_caches_index() {
        let dir = tempdir().unwrap();
        let svd_path = dir.path().join("STM32F407.svd");
        let cache_dir = dir.path().join("cache");
        fs::write(&svd_path, MINI_SVD).unwrap();

        let loaded = load_svd_file_cached(&svd_path, Some(&cache_dir), Some(dir.path())).unwrap();
        assert_eq!(loaded.index.chip_name, "STM32F407_MINI");
        assert_eq!(loaded.index.peripherals.len(), 2);
        // P1-H1: `derivedFrom="USART1"` shares the exact same Arc<Vec<SvdRegisterTemplate>>!
        assert!(
            Arc::ptr_eq(
                &loaded.index.peripherals[0].registers,
                &loaded.index.peripherals[1].registers
            ),
            "derivedFrom peripheral must share Arc register template with parent"
        );

        let mut reg = SvdRegistry::default();
        reg.upsert_chip(loaded, true);

        let hit1 = reg.lookup("USART1->CR1", None).unwrap();
        assert_eq!(hit1.address_hex, "0x4001100C");
        assert_eq!(hit1.register.fields.len(), 3);

        // Derived peripheral inherits CR1 at its own base address!
        let hit2 = reg.lookup("USART2->CR1", None).unwrap();
        assert_eq!(hit2.address_hex, "0x4000440C");

        // Second load hits compact binary cache AND preserves Arc template sharing!
        let cached = load_svd_file_cached(&svd_path, Some(&cache_dir), Some(dir.path())).unwrap();
        assert_eq!(cached.index.peripherals.len(), 2);
        assert!(
            Arc::ptr_eq(
                &cached.index.peripherals[0].registers,
                &cached.index.peripherals[1].registers
            ),
            "binary cache decode must restore shared Arc register template"
        );
        let mut reg2 = SvdRegistry::default();
        reg2.upsert_chip(cached, true);
        assert_eq!(reg2.lookup("USART2->CR1", None).unwrap().address_hex, "0x4000440C");

        // Corrupting the binary cache file falls back cleanly to XML re-parse and regenerates it.
        let bin_files: Vec<PathBuf> = fs::read_dir(&cache_dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.path()))
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("bin"))
            .collect();
        assert_eq!(bin_files.len(), 1);
        fs::write(&bin_files[0], b"ESVD\x02\xff\xffcorrupt").unwrap();
        let recovered =
            load_svd_file_cached(&svd_path, Some(&cache_dir), Some(dir.path())).unwrap();
        assert_eq!(recovered.index.peripherals.len(), 2);
        assert!(Arc::ptr_eq(
            &recovered.index.peripherals[0].registers,
            &recovered.index.peripherals[1].registers
        ));
    }

    #[test]
    fn svd_registry_negative_caches_zero_svds_and_loads_lazily() {
        let dir = tempdir().unwrap();
        let mut reg = SvdRegistry::default();
        assert!(!reg.is_discovered_for(1, &[]));
        reg.record_discovered(1, Vec::new(), &[], Some(dir.path()));
        assert!(reg.is_discovered_for(1, &[]));
        assert!(reg.find_unloaded_discovered_path(None).is_none());

        let svd_a = dir.path().join("STM32F407.svd");
        let svd_b = dir.path().join("STM32G431.svd");
        fs::write(&svd_a, MINI_SVD).unwrap();
        fs::write(&svd_b, MINI_SVD).unwrap();

        reg.record_discovered(2, vec![svd_a.clone(), svd_b.clone()], &[], Some(dir.path()));
        assert!(reg.is_discovered_for(2, &[]));
        // Summaries expose both chips for the UI chip switcher even before parsing both
        assert_eq!(reg.summaries().len(), 2);
        // Without hint, only the 1st SVD is requested for lazy load
        assert_eq!(
            reg.find_unloaded_discovered_path(None),
            Some(canonical_normalized(&svd_a))
        );
        // Hinting the 2nd chip resolves directly to `svd_b`
        assert_eq!(
            reg.find_unloaded_discovered_path(Some("STM32G431")),
            Some(canonical_normalized(&svd_b))
        );
    }
}
