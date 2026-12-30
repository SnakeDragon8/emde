//! Flash / RAM memory map parser, validator, and proportional layout generator (` ```memmap `).
//!
//! Validates region overlaps, underflows, overflows, and zero-size entries using exact 64-bit
//! unsigned address arithmetic, and computes sorted proportional segments including free gaps.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemRegionResult {
    pub index: usize,
    pub name: String,
    pub start: u64,
    pub end: u64,
    pub start_hex: String,
    pub end_hex_inclusive: String,
    pub offset: i128,
    pub size: u64,
    pub size_label: String,
    pub used: Option<u64>,
    pub used_label: Option<String>,
    pub used_pct: Option<f64>,
    pub share_pct: f64,
    pub access: Option<String>,
    pub note: Option<String>,
    pub color_slot: usize,
    pub has_overlap: bool,
    pub has_overflow: bool,
    pub has_underflow: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemOverlap {
    pub region_a: String,
    pub region_b: String,
    pub start: u64,
    pub end: u64,
    pub start_hex: String,
    pub end_hex_inclusive: String,
    pub bytes: u64,
    pub bytes_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemBarSegment {
    /// `"region"` | `"gap"` | `"overlap"` | `"overflow"`
    pub kind: String,
    pub label: String,
    pub region_index: Option<usize>,
    pub color_slot: Option<usize>,
    pub start: u64,
    pub end: u64,
    pub start_hex: String,
    pub end_hex_inclusive: String,
    pub size: u64,
    pub size_label: String,
    pub share_pct: f64,
    pub used_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemMapResult {
    pub title: Option<String>,
    pub bank: Option<String>,
    pub origin: u64,
    pub origin_hex: String,
    pub total: u64,
    pub total_label: String,
    pub end_hex_inclusive: String,
    pub allocated_bytes: u64,
    pub allocated_label: String,
    pub free_bytes: u64,
    pub free_label: String,
    pub utilization_pct: f64,
    pub regions: Vec<MemRegionResult>,
    pub segments: Vec<MemBarSegment>,
    pub overlaps: Vec<MemOverlap>,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemMapProofreadFinding {
    pub line: usize,
    pub severity: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, Default)]
struct RawRegionSpec {
    name: String,
    offset: Option<u64>,
    start: Option<u64>,
    size: Option<u64>,
    used: Option<u64>,
    access: Option<String>,
    note: Option<String>,
}

pub fn format_hex_addr(addr: u64) -> String {
    if addr <= u32::MAX as u64 {
        format!("0x{addr:08X}")
    } else {
        format!("0x{addr:016X}")
    }
}

pub fn format_byte_size(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * 1024 * 1024;

    if bytes == 0 {
        return "0 B".to_string();
    }
    if bytes >= GIB {
        if bytes.is_multiple_of(GIB) {
            format!("{} GB", bytes / GIB)
        } else {
            format!("{:.2} GB", bytes as f64 / GIB as f64)
        }
    } else if bytes >= MIB {
        if bytes.is_multiple_of(MIB) {
            format!("{} MB", bytes / MIB)
        } else {
            format!("{:.2} MB", bytes as f64 / MIB as f64)
        }
    } else if bytes >= KIB {
        if bytes.is_multiple_of(KIB) {
            format!("{} KB", bytes / KIB)
        } else {
            format!("{:.1} KB", bytes as f64 / KIB as f64)
        }
    } else {
        format!("{bytes} B")
    }
}

pub fn parse_size_or_addr(raw: &str) -> Result<u64, String> {
    let cleaned = raw
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .replace(['_', ','], "");
    if cleaned.is_empty() {
        return Err("数值为空".to_string());
    }
    let lower = cleaned.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix("0x") {
        return u64::from_str_radix(hex, 16)
            .map_err(|_| format!("无效十六进制地址/大小：{raw}"));
    }
    if let Some(bin) = lower.strip_prefix("0b") {
        return u64::from_str_radix(bin, 2).map_err(|_| format!("无效二进制数值：{raw}"));
    }

    // Split numeric prefix from optional unit suffix (B / K / KB / KiB / M / MB / MiB / G / GB / GiB)
    let split_idx = lower
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(lower.len());
    let num_part = lower[..split_idx].trim();
    let unit_part = lower[split_idx..].trim();
    if num_part.is_empty() {
        return Err(format!("无效数值：{raw}"));
    }

    let mult: f64 = match unit_part {
        "" | "b" | "byte" | "bytes" => 1.0,
        "k" | "kb" | "kib" => 1024.0,
        "m" | "mb" | "mib" => 1024.0 * 1024.0,
        "g" | "gb" | "gib" => 1024.0 * 1024.0 * 1024.0,
        _ => return Err(format!("不支持的容量单位 `{unit_part}`（可用 B/K/KB/M/MB/G/GB）")),
    };

    if !num_part.contains('.') {
        let base = num_part
            .parse::<u64>()
            .map_err(|_| format!("无效整数：{raw}"))?;
        let mult_u = mult as u64;
        return base
            .checked_mul(mult_u)
            .ok_or_else(|| format!("数值超出 64 位范围：{raw}"));
    }

    let base_f = num_part
        .parse::<f64>()
        .map_err(|_| format!("无效数值：{raw}"))?;
    if !base_f.is_finite() || base_f < 0.0 {
        return Err(format!("数值必须为非负数：{raw}"));
    }
    let val = (base_f * mult).round();
    if val > u64::MAX as f64 {
        return Err(format!("数值超出 64 位范围：{raw}"));
    }
    Ok(val as u64)
}

fn strip_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let bytes = line.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b'#' if !in_single && !in_double => return &line[..i],
            _ => {}
        }
    }
    line
}

fn unquote(s: &str) -> String {
    let t = s.trim();
    if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
        || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
    {
        t[1..t.len() - 1].to_string()
    } else {
        t.to_string()
    }
}

/// Split `{ k: v, k2: "a, b" }` pairs safely respecting quoted values.
fn split_flow_pairs(inner: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    for (i, ch) in inner.char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            ',' if !in_single && !in_double => {
                let seg = inner[start..i].trim();
                if !seg.is_empty() {
                    out.push(seg);
                }
                start = i + 1;
            }
            _ => {}
        }
    }
    let tail = inner[start..].trim();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

fn apply_region_kv(spec: &mut RawRegionSpec, key: &str, val: &str, errors: &mut Vec<String>) {
    let k = key.trim().to_ascii_lowercase();
    let v = val.trim();
    match k.as_str() {
        "name" | "label" => spec.name = unquote(v),
        "offset" => match parse_size_or_addr(v) {
            Ok(n) => spec.offset = Some(n),
            Err(e) => errors.push(format!("分区 `{}` offset 错误：{e}", spec.name)),
        },
        "start" | "addr" | "address" | "origin" => match parse_size_or_addr(v) {
            Ok(n) => spec.start = Some(n),
            Err(e) => errors.push(format!("分区 `{}` start 错误：{e}", spec.name)),
        },
        "size" | "len" | "length" => match parse_size_or_addr(v) {
            Ok(n) => spec.size = Some(n),
            Err(e) => errors.push(format!("分区 `{}` size 错误：{e}", spec.name)),
        },
        "used" => match parse_size_or_addr(v) {
            Ok(n) => spec.used = Some(n),
            Err(e) => errors.push(format!("分区 `{}` used 错误：{e}", spec.name)),
        },
        "access" | "perm" | "attr" | "attrs" | "flags" => {
            let s = unquote(v);
            if !s.is_empty() {
                spec.access = Some(s);
            }
        }
        "note" | "desc" | "description" => {
            let s = unquote(v);
            if !s.is_empty() {
                spec.note = Some(s);
            }
        }
        _ => {}
    }
}

pub fn analyze_memmap_block(code: &str) -> MemMapResult {
    let mut title: Option<String> = None;
    let mut bank: Option<String> = None;
    let mut origin: u64 = 0;
    let mut explicit_total: Option<u64> = None;
    let mut raw_regions: Vec<RawRegionSpec> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    let mut in_regions = false;
    let mut current_region: Option<RawRegionSpec> = None;

    for (line_idx, raw_line) in code.lines().enumerate() {
        let stripped = strip_comment(raw_line);
        let trimmed = stripped.trim();
        if trimmed.is_empty() {
            continue;
        }
        let indent = stripped.len() - stripped.trim_start().len();

        // Top-level keys (indent == 0 and not starting with `-`)
        if indent == 0 && !trimmed.starts_with('-') {
            if let Some(cur) = current_region.take() {
                raw_regions.push(cur);
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim();
                match key.as_str() {
                    "title" | "name" => {
                        in_regions = false;
                        let s = unquote(val);
                        if !s.is_empty() {
                            title = Some(s);
                        }
                    }
                    "bank" | "type" | "memory" => {
                        in_regions = false;
                        let s = unquote(val);
                        if !s.is_empty() {
                            bank = Some(s);
                        }
                    }
                    "origin" | "base" | "start" => {
                        in_regions = false;
                        match parse_size_or_addr(val) {
                            Ok(n) => origin = n,
                            Err(e) => errors.push(format!("第 {} 行 origin 解析失败：{e}", line_idx + 1)),
                        }
                    }
                    "total" | "size" | "capacity" => {
                        in_regions = false;
                        match parse_size_or_addr(val) {
                            Ok(n) => explicit_total = Some(n),
                            Err(e) => errors.push(format!("第 {} 行 total 解析失败：{e}", line_idx + 1)),
                        }
                    }
                    "regions" | "partitions" | "sections" => {
                        in_regions = true;
                    }
                    _ => {
                        in_regions = false;
                    }
                }
            }
            continue;
        }

        // Region item starting with `-`
        if let Some(after_dash) = trimmed.strip_prefix('-') {
            if let Some(cur) = current_region.take() {
                raw_regions.push(cur);
            }
            in_regions = true;
            let body = after_dash.trim();
            if body.starts_with('{') && body.ends_with('}') {
                let inner = &body[1..body.len() - 1];
                let mut spec = RawRegionSpec::default();
                for pair in split_flow_pairs(inner) {
                    if let Some((k, v)) = pair.split_once(':') {
                        apply_region_kv(&mut spec, k, v, &mut errors);
                    }
                }
                raw_regions.push(spec);
            } else {
                let mut spec = RawRegionSpec::default();
                if let Some((k, v)) = body.split_once(':') {
                    apply_region_kv(&mut spec, k, v, &mut errors);
                }
                current_region = Some(spec);
            }
            continue;
        }

        // Indented continuation of a multi-line YAML region item
        if in_regions {
            if let Some(cur) = current_region.as_mut() {
                if let Some((k, v)) = trimmed.split_once(':') {
                    apply_region_kv(cur, k, v, &mut errors);
                }
            }
        }
    }
    if let Some(cur) = current_region.take() {
        raw_regions.push(cur);
    }

    if raw_regions.is_empty() {
        warnings.push("未定义任何分区（请添加 `regions:` 条目）".to_string());
    }

    // Place regions (compute start/end)
    let mut placed: Vec<(RawRegionSpec, u64, u64, bool)> = Vec::with_capacity(raw_regions.len());
    let mut cursor = origin;
    let mut max_region_end = origin;
    for (idx, mut spec) in raw_regions.into_iter().enumerate() {
        if spec.name.trim().is_empty() {
            spec.name = format!("Region_{}", idx + 1);
        }
        let size = spec.size.unwrap_or(0);
        let (start, has_underflow) = if let Some(abs_start) = spec.start {
            (abs_start, abs_start < origin)
        } else if let Some(off) = spec.offset {
            (origin.saturating_add(off), false)
        } else {
            (cursor, false)
        };
        let end = start.saturating_add(size);
        cursor = end;
        if end > max_region_end {
            max_region_end = end;
        }
        placed.push((spec, start, end, has_underflow));
    }

    let total = explicit_total.unwrap_or_else(|| max_region_end.saturating_sub(origin));
    let total_end = origin.saturating_add(total);

    // Pairwise overlap detection
    let mut overlaps: Vec<MemOverlap> = Vec::new();
    let mut region_overlap_flags = vec![false; placed.len()];
    for i in 0..placed.len() {
        let (ref si, start_i, end_i, _) = placed[i];
        if start_i >= end_i {
            continue;
        }
        for j in (i + 1)..placed.len() {
            let (ref sj, start_j, end_j, _) = placed[j];
            if start_j >= end_j {
                continue;
            }
            let ov_start = start_i.max(start_j);
            let ov_end = end_i.min(end_j);
            if ov_start < ov_end {
                region_overlap_flags[i] = true;
                region_overlap_flags[j] = true;
                let bytes = ov_end - ov_start;
                overlaps.push(MemOverlap {
                    region_a: si.name.clone(),
                    region_b: sj.name.clone(),
                    start: ov_start,
                    end: ov_end,
                    start_hex: format_hex_addr(ov_start),
                    end_hex_inclusive: format_hex_addr(ov_end - 1),
                    bytes,
                    bytes_label: format_byte_size(bytes),
                });
            }
        }
    }

    for ov in &overlaps {
        errors.push(format!(
            "分区重叠：{} 与 {} 在 {}..{} 重叠 {}",
            ov.region_a, ov.region_b, ov.start_hex, ov.end_hex_inclusive, ov.bytes_label
        ));
    }

    // Build MemRegionResult list
    let mut regions: Vec<MemRegionResult> = Vec::with_capacity(placed.len());
    for (idx, (spec, start, end, has_underflow)) in placed.iter().enumerate() {
        let size = end.saturating_sub(*start);
        let has_overflow = explicit_total.is_some() && *end > total_end;
        let has_overlap = region_overlap_flags[idx];
        let mut r_warnings = Vec::new();

        if size == 0 {
            let msg = format!("分区 `{}` 大小为 0", spec.name);
            r_warnings.push(msg.clone());
            warnings.push(msg);
        }
        if *has_underflow {
            let msg = format!(
                "分区 `{}` 起始地址 {} 低于基址 {}",
                spec.name,
                format_hex_addr(*start),
                format_hex_addr(origin)
            );
            r_warnings.push(msg.clone());
            errors.push(msg);
        }
        if has_overflow {
            let excess = end.saturating_sub(total_end);
            let msg = format!(
                "分区 `{}` 越界：结束地址 {} 超出总容量上限 {}（溢出 {}）",
                spec.name,
                format_hex_addr(end.saturating_sub(1)),
                format_hex_addr(total_end.saturating_sub(1)),
                format_byte_size(excess)
            );
            r_warnings.push(msg.clone());
            errors.push(msg);
        }
        if let Some(used) = spec.used {
            if used > size {
                let msg = format!(
                    "分区 `{}` 已用量 {} 超出分区容量 {}",
                    spec.name,
                    format_byte_size(used),
                    format_byte_size(size)
                );
                r_warnings.push(msg.clone());
                errors.push(msg);
            }
        }

        let share_pct = if total > 0 {
            (size as f64 / total as f64) * 100.0
        } else {
            0.0
        };
        let used_pct = spec.used.map(|u| {
            if size > 0 {
                (u as f64 / size as f64) * 100.0
            } else {
                0.0
            }
        });
        let end_hex_inclusive = if size > 0 {
            format_hex_addr(*end - 1)
        } else {
            format_hex_addr(*start)
        };

        regions.push(MemRegionResult {
            index: idx,
            name: spec.name.clone(),
            start: *start,
            end: *end,
            start_hex: format_hex_addr(*start),
            end_hex_inclusive,
            offset: (*start as i128) - (origin as i128),
            size,
            size_label: format_byte_size(size),
            used: spec.used,
            used_label: spec.used.map(format_byte_size),
            used_pct,
            share_pct,
            access: spec.access.clone(),
            note: spec.note.clone(),
            color_slot: idx % 6,
            has_overlap,
            has_overflow,
            has_underflow: *has_underflow,
            warnings: r_warnings,
        });
    }

    // Build exact sweep-line bar segments across [origin, max(total_end, max_region_end)]
    // so overlaps, free gaps, and overflow tails are all accurately represented.
    let bar_end = total_end.max(max_region_end);
    let bar_span = bar_end.saturating_sub(origin);
    let mut coords: Vec<u64> = Vec::with_capacity(regions.len() * 2 + 2);
    coords.push(origin);
    if total_end > origin {
        coords.push(total_end);
    }
    for r in &regions {
        if r.size == 0 {
            continue;
        }
        let s = r.start.max(origin);
        let e = r.end.max(origin);
        if e > s {
            coords.push(s);
            coords.push(e);
        }
    }
    coords.sort_unstable();
    coords.dedup();

    let mut segments: Vec<MemBarSegment> = Vec::new();
    let mut allocated_within_total: u64 = 0;

    for w in coords.windows(2) {
        let seg_s = w[0];
        let seg_e = w[1];
        if seg_e <= seg_s {
            continue;
        }
        let seg_size = seg_e - seg_s;
        let covering: Vec<&MemRegionResult> = regions
            .iter()
            .filter(|r| r.size > 0 && r.start <= seg_s && r.end >= seg_e)
            .collect();

        let in_total = seg_e <= total_end;
        if in_total && !covering.is_empty() {
            allocated_within_total = allocated_within_total.saturating_add(seg_size);
        }

        let share_pct = if bar_span > 0 {
            (seg_size as f64 / bar_span as f64) * 100.0
        } else {
            0.0
        };

        let (kind, label, region_index, color_slot, used_pct) = if !in_total && !covering.is_empty() {
            let names = covering
                .iter()
                .map(|r| r.name.as_str())
                .collect::<Vec<_>>()
                .join(" + ");
            (
                "overflow".to_string(),
                format!("越界: {names}"),
                Some(covering[0].index),
                None,
                None,
            )
        } else if covering.len() > 1 {
            let names = covering
                .iter()
                .map(|r| r.name.as_str())
                .collect::<Vec<_>>()
                .join(" ∩ ");
            (
                "overlap".to_string(),
                format!("重叠: {names}"),
                Some(covering[0].index),
                None,
                None,
            )
        } else if covering.len() == 1 {
            let r = covering[0];
            (
                "region".to_string(),
                r.name.clone(),
                Some(r.index),
                Some(r.color_slot),
                r.used_pct,
            )
        } else {
            (
                "gap".to_string(),
                "空闲".to_string(),
                None,
                None,
                None,
            )
        };

        segments.push(MemBarSegment {
            kind,
            label,
            region_index,
            color_slot,
            start: seg_s,
            end: seg_e,
            start_hex: format_hex_addr(seg_s),
            end_hex_inclusive: format_hex_addr(seg_e - 1),
            size: seg_size,
            size_label: format_byte_size(seg_size),
            share_pct,
            used_pct,
        });
    }

    let free_bytes = total.saturating_sub(allocated_within_total);
    let utilization_pct = if total > 0 {
        (allocated_within_total as f64 / total as f64) * 100.0
    } else {
        0.0
    };
    let end_hex_inclusive = if total > 0 {
        format_hex_addr(total_end - 1)
    } else {
        format_hex_addr(origin)
    };

    MemMapResult {
        title,
        bank,
        origin,
        origin_hex: format_hex_addr(origin),
        total,
        total_label: format_byte_size(total),
        end_hex_inclusive,
        allocated_bytes: allocated_within_total,
        allocated_label: format_byte_size(allocated_within_total),
        free_bytes,
        free_label: format_byte_size(free_bytes),
        utilization_pct,
        regions,
        segments,
        overlaps,
        warnings,
        errors,
    }
}

/// Scan all ```` ```memmap ```` blocks in a Markdown document for Engineering Proofread issues.
pub fn scan_markdown_memmap_proofread(markdown: &str) -> Vec<MemMapProofreadFinding> {
    let mut findings = Vec::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        if let Some(rest) = trimmed.strip_prefix("```").or_else(|| trimmed.strip_prefix("~~~")) {
            let fence_ch = trimmed.as_bytes()[0];
            let fence_len = trimmed.bytes().take_while(|&b| b == fence_ch).count();
            let lang = rest.trim_start_matches(fence_ch as char).split_whitespace().next().unwrap_or("");
            let start_line = i + 1;
            i += 1;
            let mut body = Vec::new();
            while i < lines.len() {
                let lt = lines[i].trim_start();
                let close_len = lt.bytes().take_while(|&b| b == fence_ch).count();
                if close_len >= fence_len && lt[close_len..].trim().is_empty() {
                    i += 1;
                    break;
                }
                body.push(lines[i]);
                i += 1;
            }
            if lang.eq_ignore_ascii_case("memmap") {
                let res = analyze_memmap_block(&body.join("\n"));
                for err in res.errors {
                    findings.push(MemMapProofreadFinding {
                        line: start_line,
                        severity: "error".to_string(),
                        title: format!(
                            "内存分区校验（{}）：{err}",
                            res.bank.as_deref().unwrap_or("memmap")
                        ),
                        detail: err,
                    });
                }
            }
            continue;
        }
        i += 1;
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clean_stm32_flash_layout_with_gaps_and_used() {
        let src = r#"
bank: Flash
origin: 0x08000000
total: 512K
regions:
  - { name: "Bootloader", offset: 0x00000, size: 32K, used: 24K, access: "RX" }
  - { name: "App_A",      offset: 0x08000, size: 224K, used: 180K, access: "RX" }
  - { name: "App_B",      offset: 0x40000, size: 224K, access: "RX" }
  - { name: "Param",      offset: 0x78000, size: 32K, access: "RW" }
"#;
        let res = analyze_memmap_block(src);
        assert!(res.errors.is_empty(), "unexpected errors: {:?}", res.errors);
        assert_eq!(res.origin, 0x0800_0000);
        assert_eq!(res.total, 512 * 1024);
        assert_eq!(res.allocated_bytes, 512 * 1024);
        assert_eq!(res.free_bytes, 0);
        assert_eq!(res.regions.len(), 4);
        assert_eq!(res.regions[0].start_hex, "0x08000000");
        assert_eq!(res.regions[0].end_hex_inclusive, "0x08007FFF");
        assert_eq!(res.regions[3].start_hex, "0x08078000");
        assert_eq!(res.regions[3].end_hex_inclusive, "0x0807FFFF");
    }

    #[test]
    fn detects_overlap_and_overflow_precisely() {
        let src = r#"
origin: 0x08000000
total: 128K
regions:
  - { name: "Boot", offset: 0x00000, size: 48K }
  - { name: "App",  offset: 0x08000, size: 128K }
"#;
        let res = analyze_memmap_block(src);
        assert_eq!(res.overlaps.len(), 1);
        assert_eq!(res.overlaps[0].bytes, 16 * 1024);
        assert!(res.regions[0].has_overlap);
        assert!(res.regions[1].has_overlap);
        assert!(res.regions[1].has_overflow);
        assert!(res.segments.iter().any(|s| s.kind == "overlap"));
        assert!(res.segments.iter().any(|s| s.kind == "overflow"));
        assert!(res.errors.len() >= 2);
    }

    #[test]
    fn computes_free_gaps_and_sequential_packing() {
        let src = r#"
origin: 0x20000000
total: 128K
regions:
  - { name: "Data",  size: 16K }
  - { name: "BSS",   size: 32K }
  - { name: "Stack", offset: 0x1C000, size: 16K }
"#;
        let res = analyze_memmap_block(src);
        assert!(res.errors.is_empty());
        assert_eq!(res.regions[1].start, 0x2000_0000 + 16 * 1024);
        assert_eq!(res.allocated_bytes, 64 * 1024);
        assert_eq!(res.free_bytes, 64 * 1024);
        assert!(res.segments.iter().any(|s| s.kind == "gap" && s.size == 64 * 1024));
    }

    #[test]
    fn proofread_reports_memmap_errors() {
        let md = "# Memory\n\n```memmap\norigin: 0x08000000\ntotal: 64K\nregions:\n  - { name: \"A\", offset: 0, size: 96K }\n```\n";
        let findings = scan_markdown_memmap_proofread(md);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].line, 3);
        assert_eq!(findings[0].severity, "error");
    }
}
