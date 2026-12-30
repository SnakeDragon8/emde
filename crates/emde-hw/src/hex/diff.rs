//! Insertion-realigning binary diff (Myers via `similar`) and Intel HEX address-aligned diff.

use crate::hex::input::{AddressSegment, ParsedHexData};
use serde::{Deserialize, Serialize};
use similar::{Algorithm, DiffOp};
use std::time::{Duration, Instant};

const ROW_WIDTH: usize = 16;
const WINDOW_CHUNK_BYTES: usize = 16 * 1024;
const DIRECT_DIFF_LIMIT: usize = 32 * 1024;
pub const MAX_DIFF_ROWS: usize = 8192;
const DIFF_SLICE_DEADLINE: Duration = Duration::from_millis(80);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HexDiffMode {
    RealignedBytes,
    IntelHexAddress,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HexDiffCellKind {
    Equal,
    Modified,
    Added,
    Removed,
    Empty,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexDiffCell {
    pub left: Option<u8>,
    pub right: Option<u8>,
    pub kind: HexDiffCellKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexDiffRow {
    pub row_index: usize,
    pub address: u64,
    pub left_offset: Option<usize>,
    pub right_offset: Option<usize>,
    pub has_diff: bool,
    pub cells: Vec<HexDiffCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexDiffStats {
    pub left_bytes: usize,
    pub right_bytes: usize,
    pub equal_bytes: usize,
    pub modified_bytes: usize,
    pub added_bytes: usize,
    pub removed_bytes: usize,
    pub diff_row_indices: Vec<usize>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexDiffResult {
    pub mode: HexDiffMode,
    pub left_label: String,
    pub right_label: String,
    #[serde(default)]
    pub has_custom_labels: bool,
    pub stats: HexDiffStats,
    pub rows: Vec<HexDiffRow>,
    pub warnings: Vec<String>,
}

struct SegCursor<'a> {
    segs: Vec<&'a AddressSegment>,
    seg_idx: usize,
    byte_idx: usize,
}

impl<'a> SegCursor<'a> {
    fn new(segments: &'a [AddressSegment]) -> Self {
        let mut segs: Vec<&'a AddressSegment> =
            segments.iter().filter(|s| !s.bytes.is_empty()).collect();
        segs.sort_by_key(|s| s.start_addr);
        Self {
            segs,
            seg_idx: 0,
            byte_idx: 0,
        }
    }

    #[inline]
    fn current_addr(&self) -> Option<u64> {
        let seg = self.segs.get(self.seg_idx)?;
        Some(seg.start_addr + self.byte_idx as u64)
    }

    #[inline]
    fn take_at(&mut self, target_addr: u64) -> Option<u8> {
        while let Some(seg) = self.segs.get(self.seg_idx) {
            let cur = seg.start_addr + self.byte_idx as u64;
            if cur > target_addr {
                return None;
            }
            let seg_end = seg.start_addr + seg.bytes.len() as u64;
            if target_addr >= seg_end {
                self.seg_idx += 1;
                self.byte_idx = 0;
                continue;
            }
            let offset = (target_addr - seg.start_addr) as usize;
            let byte = seg.bytes[offset];
            if offset + 1 >= seg.bytes.len() {
                self.seg_idx += 1;
                self.byte_idx = 0;
            } else {
                self.byte_idx = offset + 1;
            }
            return Some(byte);
        }
        None
    }
}

fn diff_intel_hex_segments(
    left: &ParsedHexData,
    right: &ParsedHexData,
    left_label: String,
    right_label: String,
    has_custom_labels: bool,
) -> HexDiffResult {
    let left_bytes: usize = left.segments.iter().map(|s| s.bytes.len()).sum();
    let right_bytes: usize = right.segments.iter().map(|s| s.bytes.len()).sum();

    let mut left_cur = SegCursor::new(&left.segments);
    let mut right_cur = SegCursor::new(&right.segments);

    let mut rows = Vec::new();
    let mut equal_bytes = 0usize;
    let mut modified_bytes = 0usize;
    let mut added_bytes = 0usize;
    let mut removed_bytes = 0usize;
    let mut diff_row_indices = Vec::new();
    let mut truncated = false;

    while let Some(next_addr) = match (left_cur.current_addr(), right_cur.current_addr()) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    } {
        if rows.len() >= MAX_DIFF_ROWS {
            truncated = true;
            break;
        }
        let base = next_addr & !(ROW_WIDTH as u64 - 1);
        let mut cells = Vec::with_capacity(ROW_WIDTH);
        let mut has_diff = false;
        for col in 0..ROW_WIDTH {
            let addr = base + col as u64;
            let l = left_cur.take_at(addr);
            let r = right_cur.take_at(addr);
            let kind = match (l, r) {
                (Some(a), Some(b)) if a == b => {
                    equal_bytes += 1;
                    HexDiffCellKind::Equal
                }
                (Some(_), Some(_)) => {
                    modified_bytes += 1;
                    has_diff = true;
                    HexDiffCellKind::Modified
                }
                (None, Some(_)) => {
                    added_bytes += 1;
                    has_diff = true;
                    HexDiffCellKind::Added
                }
                (Some(_), None) => {
                    removed_bytes += 1;
                    has_diff = true;
                    HexDiffCellKind::Removed
                }
                (None, None) => HexDiffCellKind::Empty,
            };
            cells.push(HexDiffCell {
                left: l,
                right: r,
                kind,
            });
        }
        let row_index = rows.len();
        if has_diff {
            diff_row_indices.push(row_index);
        }
        rows.push(HexDiffRow {
            row_index,
            address: base,
            left_offset: None,
            right_offset: None,
            has_diff,
            cells,
        });
    }

    let mut warnings = left.warnings.clone();
    warnings.extend(right.warnings.iter().cloned());
    if truncated {
        warnings.push(format!("差异行数超过 {MAX_DIFF_ROWS} 行显示上限，已截断尾部"));
    }

    HexDiffResult {
        mode: HexDiffMode::IntelHexAddress,
        left_label,
        right_label,
        has_custom_labels,
        stats: HexDiffStats {
            left_bytes,
            right_bytes,
            equal_bytes,
            modified_bytes,
            added_bytes,
            removed_bytes,
            diff_row_indices,
            truncated,
        },
        rows,
        warnings,
    }
}

struct AlignedUnit {
    left_off: Option<usize>,
    right_off: Option<usize>,
    cell: HexDiffCell,
}

#[derive(Default)]
struct DiffAccum {
    units: Vec<AlignedUnit>,
    equal_bytes: usize,
    modified_bytes: usize,
    added_bytes: usize,
    removed_bytes: usize,
}

fn push_diff_ops_for_slice(
    left: &[u8],
    right: &[u8],
    left_base: usize,
    right_base: usize,
    acc: &mut DiffAccum,
) {
    let unit_cap = MAX_DIFF_ROWS * ROW_WIDTH;
    let deadline = Some(Instant::now() + DIFF_SLICE_DEADLINE);
    let ops = similar::capture_diff_slices_deadline(Algorithm::Myers, left, right, deadline);
    for op in ops {
        if acc.units.len() >= unit_cap {
            break;
        }
        match op {
            DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                for k in 0..len {
                    if acc.units.len() >= unit_cap {
                        break;
                    }
                    let b = left[old_index + k];
                    acc.equal_bytes += 1;
                    acc.units.push(AlignedUnit {
                        left_off: Some(left_base + old_index + k),
                        right_off: Some(right_base + new_index + k),
                        cell: HexDiffCell {
                            left: Some(b),
                            right: Some(b),
                            kind: HexDiffCellKind::Equal,
                        },
                    });
                }
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                let common = old_len.min(new_len);
                for k in 0..common {
                    if acc.units.len() >= unit_cap {
                        break;
                    }
                    acc.modified_bytes += 1;
                    acc.units.push(AlignedUnit {
                        left_off: Some(left_base + old_index + k),
                        right_off: Some(right_base + new_index + k),
                        cell: HexDiffCell {
                            left: Some(left[old_index + k]),
                            right: Some(right[new_index + k]),
                            kind: HexDiffCellKind::Modified,
                        },
                    });
                }
                for k in common..old_len {
                    if acc.units.len() >= unit_cap {
                        break;
                    }
                    acc.removed_bytes += 1;
                    acc.units.push(AlignedUnit {
                        left_off: Some(left_base + old_index + k),
                        right_off: None,
                        cell: HexDiffCell {
                            left: Some(left[old_index + k]),
                            right: None,
                            kind: HexDiffCellKind::Removed,
                        },
                    });
                }
                for k in common..new_len {
                    if acc.units.len() >= unit_cap {
                        break;
                    }
                    acc.added_bytes += 1;
                    acc.units.push(AlignedUnit {
                        left_off: None,
                        right_off: Some(right_base + new_index + k),
                        cell: HexDiffCell {
                            left: None,
                            right: Some(right[new_index + k]),
                            kind: HexDiffCellKind::Added,
                        },
                    });
                }
            }
            DiffOp::Delete {
                old_index, old_len, ..
            } => {
                for k in 0..old_len {
                    if acc.units.len() >= unit_cap {
                        break;
                    }
                    acc.removed_bytes += 1;
                    acc.units.push(AlignedUnit {
                        left_off: Some(left_base + old_index + k),
                        right_off: None,
                        cell: HexDiffCell {
                            left: Some(left[old_index + k]),
                            right: None,
                            kind: HexDiffCellKind::Removed,
                        },
                    });
                }
            }
            DiffOp::Insert {
                new_index, new_len, ..
            } => {
                for k in 0..new_len {
                    if acc.units.len() >= unit_cap {
                        break;
                    }
                    acc.added_bytes += 1;
                    acc.units.push(AlignedUnit {
                        left_off: None,
                        right_off: Some(right_base + new_index + k),
                        cell: HexDiffCell {
                            left: None,
                            right: Some(right[new_index + k]),
                            kind: HexDiffCellKind::Added,
                        },
                    });
                }
            }
        }
    }
}

/// Compute insertion-realigning diff or Intel HEX address-aligned diff between two parsed inputs.
pub fn compute_hex_diff(
    left: &ParsedHexData,
    right: &ParsedHexData,
    left_label: String,
    right_label: String,
) -> HexDiffResult {
    compute_hex_diff_with_labels(left, right, left_label, right_label, true)
}

/// Compute hex diff with an explicit flag indicating whether `left_label`/`right_label`
/// are user/file-provided custom names rather than default inline labels (`A`/`B`).
pub fn compute_hex_diff_with_labels(
    left: &ParsedHexData,
    right: &ParsedHexData,
    left_label: String,
    right_label: String,
    has_custom_labels: bool,
) -> HexDiffResult {
    if left.is_intel_hex && right.is_intel_hex {
        return diff_intel_hex_segments(left, right, left_label, right_label, has_custom_labels);
    }

    let mut acc = DiffAccum {
        units: Vec::with_capacity(left.bytes.len().max(right.bytes.len())),
        ..Default::default()
    };
    let mut warnings = left.warnings.clone();
    warnings.extend(right.warnings.iter().cloned());

    let max_len = left.bytes.len().max(right.bytes.len());
    let mut truncated_early = false;
    if max_len <= DIRECT_DIFF_LIMIT {
        push_diff_ops_for_slice(&left.bytes, &right.bytes, 0, 0, &mut acc);
    } else {
        // Windowed 16 KB chunk comparison with 80ms deadline per slice so high-entropy firmware binaries stay responsive
        warnings.push("大体积二进制文件已按 16 KB 窗口分块对比以保持响应速度".to_string());
        let mut off = 0usize;
        while off < max_len {
            if acc.units.len() >= MAX_DIFF_ROWS * ROW_WIDTH {
                truncated_early = true;
                break;
            }
            let l_end = (off + WINDOW_CHUNK_BYTES).min(left.bytes.len());
            let r_end = (off + WINDOW_CHUNK_BYTES).min(right.bytes.len());
            let l_slice = if off < left.bytes.len() {
                &left.bytes[off..l_end]
            } else {
                &[]
            };
            let r_slice = if off < right.bytes.len() {
                &right.bytes[off..r_end]
            } else {
                &[]
            };
            push_diff_ops_for_slice(l_slice, r_slice, off, off, &mut acc);
            off += WINDOW_CHUNK_BYTES;
        }
    }

    let base_addr = left.base_address.min(right.base_address);
    let mut rows = Vec::new();
    let mut diff_row_indices = Vec::new();
    let mut truncated = truncated_early;

    for (row_idx, chunk) in acc.units.chunks(ROW_WIDTH).enumerate() {
        if row_idx >= MAX_DIFF_ROWS {
            truncated = true;
            break;
        }
        let left_offset = chunk.iter().find_map(|u| u.left_off);
        let right_offset = chunk.iter().find_map(|u| u.right_off);
        let has_diff = chunk
            .iter()
            .any(|u| u.cell.kind != HexDiffCellKind::Equal);
        if has_diff {
            diff_row_indices.push(row_idx);
        }
        rows.push(HexDiffRow {
            row_index: row_idx,
            address: base_addr + (row_idx * ROW_WIDTH) as u64,
            left_offset,
            right_offset,
            has_diff,
            cells: chunk.iter().map(|u| u.cell.clone()).collect(),
        });
    }

    if truncated {
        warnings.push(format!("差异行数超过 {MAX_DIFF_ROWS} 行显示上限，已截断尾部"));
    }

    HexDiffResult {
        mode: HexDiffMode::RealignedBytes,
        left_label,
        right_label,
        has_custom_labels,
        stats: HexDiffStats {
            left_bytes: left.bytes.len(),
            right_bytes: right.bytes.len(),
            equal_bytes: acc.equal_bytes,
            modified_bytes: acc.modified_bytes,
            added_bytes: acc.added_bytes,
            removed_bytes: acc.removed_bytes,
            diff_row_indices,
            truncated,
        },
        rows,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hex::input::parse_hex_payload;

    #[test]
    fn realigns_inserted_byte_without_cascading_mismatch() {
        let left = parse_hex_payload("AA 55 01 02 03 04 05 06");
        let right = parse_hex_payload("AA 55 FF 01 02 03 04 05 06");
        let diff = compute_hex_diff(&left, &right, "left".into(), "right".into());
        assert_eq!(diff.mode, HexDiffMode::RealignedBytes);
        assert_eq!(diff.stats.added_bytes, 1);
        assert_eq!(diff.stats.equal_bytes, 8);
        assert_eq!(diff.stats.modified_bytes, 0);
    }

    #[test]
    fn aligns_intel_hex_by_physical_address() {
        let left = parse_hex_payload(":040010001122334442\n:00000001FF\n");
        let right = parse_hex_payload(":040010001122FF4476\n:00000001FF\n");
        let diff = compute_hex_diff(&left, &right, "a.hex".into(), "b.hex".into());
        assert_eq!(diff.mode, HexDiffMode::IntelHexAddress);
        assert_eq!(diff.rows[0].address, 0x0010);
        assert_eq!(diff.stats.modified_bytes, 1);
        assert_eq!(diff.stats.equal_bytes, 3);
    }

    #[test]
    fn intel_hex_two_pointer_merge_handles_sparse_and_misaligned_segments() {
        let left = ParsedHexData {
            bytes: Vec::new(),
            base_address: 0x0013,
            segments: vec![
                AddressSegment {
                    start_addr: 0x0013,
                    bytes: vec![0xAA, 0xBB, 0xCC],
                },
                AddressSegment {
                    start_addr: 0x0032,
                    bytes: vec![0x10, 0x20],
                },
            ],
            is_intel_hex: true,
            warnings: Vec::new(),
        };
        let right = ParsedHexData {
            bytes: Vec::new(),
            base_address: 0x0014,
            segments: vec![
                AddressSegment {
                    start_addr: 0x0014,
                    bytes: vec![0xBB, 0xDD, 0xEE],
                },
                AddressSegment {
                    start_addr: 0x0050,
                    bytes: vec![0x99],
                },
            ],
            is_intel_hex: true,
            warnings: Vec::new(),
        };
        let diff = compute_hex_diff(&left, &right, "l.hex".into(), "r.hex".into());
        assert_eq!(diff.mode, HexDiffMode::IntelHexAddress);
        assert_eq!(
            diff.rows.iter().map(|r| r.address).collect::<Vec<_>>(),
            vec![0x0010, 0x0030, 0x0050]
        );
        assert_eq!(diff.stats.left_bytes, 5);
        assert_eq!(diff.stats.right_bytes, 4);
        assert_eq!(diff.stats.equal_bytes, 1); // 0x0014 == 0xBB
        assert_eq!(diff.stats.modified_bytes, 1); // 0x0015 CC -> DD
        assert_eq!(diff.stats.removed_bytes, 3); // 0x0013, 0x0032, 0x0033
        assert_eq!(diff.stats.added_bytes, 2); // 0x0016, 0x0050
    }

    #[test]
    fn high_entropy_256kb_diff_finishes_within_deadline_budget() {
        let mut l = Vec::with_capacity(256 * 1024);
        let mut r = Vec::with_capacity(256 * 1024);
        let mut s1 = 0x1234_5678u32;
        let mut s2 = 0x9E37_79B9u32;
        for _ in 0..(256 * 1024) {
            s1 = s1.wrapping_mul(1664525).wrapping_add(1013904223);
            s2 = s2.wrapping_mul(1664525).wrapping_add(1013904223);
            l.push((s1 >> 24) as u8);
            r.push((s2 >> 24) as u8);
        }
        let left = ParsedHexData {
            bytes: l,
            base_address: 0,
            segments: Vec::new(),
            is_intel_hex: false,
            warnings: Vec::new(),
        };
        let right = ParsedHexData {
            bytes: r,
            base_address: 0,
            segments: Vec::new(),
            is_intel_hex: false,
            warnings: Vec::new(),
        };
        let t0 = Instant::now();
        let diff = compute_hex_diff(&left, &right, "a.bin".into(), "b.bin".into());
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(diff.rows.len() <= MAX_DIFF_ROWS);
        assert!(
            elapsed_ms < 2000,
            "256 KB high-entropy diff took {elapsed_ms} ms (must not hang)"
        );
    }
}
