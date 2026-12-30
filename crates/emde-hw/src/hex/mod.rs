//! Top-level `hex` and `hexdiff` analysis entrypoints.

pub mod convert;
pub mod crc;
pub mod diff;
pub mod dsl;
pub mod input;
pub mod unpack;

use crate::{Endianness, StructLayoutIr};
use convert::{inspect_byte_selection, HexSelectionInspection};
use crc::{evaluate_verify, VerifyResult, VerifyStatus};
use diff::{compute_hex_diff_with_labels, HexDiffResult};
use dsl::evaluate_fields_dsl;
use input::{
    parse_hex_directives_and_body, parse_hex_payload, try_parse_intel_hex, AddressSegment,
    HexDirectives, ParsedHexData,
};
use serde::{Deserialize, Serialize};
use unpack::{unpack_struct_layout, HexFieldNode};

/// Byte threshold above which `analyze_hex_block` omits inline bytes and instructs the frontend
/// to stream visible rows via Tauri v2 Raw Response pagination (`read_binary_slice`).
pub const INLINE_HEX_BYTE_LIMIT: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HexSourceKind {
    Inline,
    ExternalBinary,
    IntelHex,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HexAnalysisOverrides {
    pub endian: Option<Endianness>,
    pub verify_algorithm: Option<String>,
    pub verify_range: Option<String>,
    pub verify_target: Option<String>,
    pub verify_endian: Option<Endianness>,
    pub struct_name: Option<String>,
    pub packed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HexAnalysisResult {
    pub source_kind: HexSourceKind,
    pub label: Option<String>,
    pub directives: HexDirectives,
    pub endian: Endianness,
    pub base_address: u64,
    pub total_bytes: u64,
    /// Inline byte payload for blocks <= 64 KB; `None` when paged through `binary_handle`.
    pub inline_bytes: Option<Vec<u8>>,
    /// Opaque handle into `BinaryBufferStore` when backed by an external file > 64 KB.
    pub binary_handle: Option<String>,
    pub file_offset: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub segments: Vec<AddressSegment>,
    pub bound_struct_name: Option<String>,
    pub fields: Vec<HexFieldNode>,
    pub verifications: Vec<VerifyResult>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct HexSourceMeta {
    pub source_kind: HexSourceKind,
    pub total_bytes: u64,
    pub binary_handle: Option<String>,
    pub file_offset: u64,
}

/// Analyze inline or pre-loaded external bytes for a ```` ```hex ```` block.
pub fn analyze_hex_data(
    directives: HexDirectives,
    parsed: ParsedHexData,
    meta: HexSourceMeta,
    struct_layout: Option<&StructLayoutIr>,
    overrides: Option<&HexAnalysisOverrides>,
) -> HexAnalysisResult {
    let default_endian = overrides
        .and_then(|o| o.endian)
        .or_else(|| directives.bind.as_ref().and_then(|b| b.endian))
        .or(directives.endian)
        .unwrap_or(Endianness::Little);

    let mut warnings = parsed.warnings;
    let mut fields = Vec::new();
    let mut bound_struct_name = None;

    if let Some(ref dsl) = directives.fields_dsl {
        match evaluate_fields_dsl(dsl, &parsed.bytes, default_endian) {
            Ok((dsl_fields, dsl_warns)) => {
                fields = dsl_fields;
                warnings.extend(dsl_warns);
            }
            Err(err) => {
                warnings.push(format!("fields 语法错误：{err}"));
            }
        }
    } else if let Some(layout) = struct_layout {
        bound_struct_name = Some(layout.name.clone());
        let (st_fields, st_warns) =
            unpack_struct_layout(layout, &parsed.bytes, Some(default_endian));
        fields = st_fields;
        warnings.extend(st_warns);
    } else if let Some(ref bind) = directives.bind {
        bound_struct_name = Some(bind.struct_name.clone());
        warnings.push(format!("未找到绑定的 C 结构体定义：{}", bind.struct_name));
    }

    let mut effective_verifies = directives.verifies.clone();
    if let Some(ov) = overrides {
        if let Some(ref algo) = ov.verify_algorithm {
            if !algo.trim().is_empty() {
                let width_bytes = match algo.as_str() {
                    a if a.starts_with("crc8") || a == "sum8" || a == "xor8" => 1,
                    a if a.starts_with("crc32") => 4,
                    _ => 2,
                };
                let v = input::VerifyDirective {
                    algorithm: algo.trim().to_ascii_lowercase(),
                    range: ov
                        .verify_range
                        .clone()
                        .unwrap_or_else(|| format!("0..-{width_bytes}")),
                    target: ov
                        .verify_target
                        .clone()
                        .or_else(|| Some(format!("-{width_bytes}.."))),
                    endian: ov.verify_endian.or(Some(default_endian)),
                    custom_width: None,
                    custom_poly: None,
                    custom_init: None,
                    custom_refin: None,
                    custom_refout: None,
                    custom_xorout: None,
                };
                if effective_verifies.is_empty() {
                    effective_verifies.push(v);
                } else {
                    effective_verifies[0] = v;
                }
            }
        }
    }

    let verifications = effective_verifies
        .iter()
        .map(|v| evaluate_verify(v, &parsed.bytes, default_endian))
        .collect();

    let inline_bytes =
        if meta.binary_handle.is_some() && meta.total_bytes as usize > INLINE_HEX_BYTE_LIMIT {
            None
        } else {
            Some(parsed.bytes)
        };

    HexAnalysisResult {
        source_kind: meta.source_kind,
        label: directives.label.clone(),
        directives,
        endian: default_endian,
        base_address: parsed.base_address,
        total_bytes: meta.total_bytes,
        inline_bytes,
        binary_handle: meta.binary_handle,
        file_offset: meta.file_offset,
        segments: Vec::new(),
        bound_struct_name,
        fields,
        verifications,
        warnings,
    }
}

/// Convenience helper for inline-only `hex` blocks (also used directly in unit tests & proofread).
pub fn analyze_inline_hex_block(
    raw: &str,
    struct_layout: Option<&StructLayoutIr>,
    overrides: Option<&HexAnalysisOverrides>,
) -> HexAnalysisResult {
    let (directives, body) = parse_hex_directives_and_body(raw);
    let parsed = parse_hex_payload(&body);
    let total_bytes = parsed.bytes.len() as u64;
    let source_kind = if parsed.is_intel_hex {
        HexSourceKind::IntelHex
    } else {
        HexSourceKind::Inline
    };
    analyze_hex_data(
        directives,
        parsed,
        HexSourceMeta {
            source_kind,
            total_bytes,
            binary_handle: None,
            file_offset: 0,
        },
        struct_layout,
        overrides,
    )
}

/// Parse an external file's bytes into `ParsedHexData`, auto-detecting Intel HEX when UTF-8 text starts with `:`.
pub fn parse_external_file_bytes(raw_bytes: Vec<u8>, base_offset: u64) -> ParsedHexData {
    if raw_bytes.first() == Some(&b':') {
        if let Ok(as_text) = std::str::from_utf8(&raw_bytes) {
            if let Some(ihex_parsed) = try_parse_intel_hex(as_text) {
                return ihex_parsed;
            }
        }
    }
    ParsedHexData {
        bytes: raw_bytes,
        base_address: base_offset,
        segments: Vec::new(),
        is_intel_hex: false,
        warnings: Vec::new(),
    }
}

/// Split an inline `hexdiff` block on a standalone `---` separator line.
pub fn split_inline_hexdiff_body(body: &str) -> (String, String) {
    let mut left_lines = Vec::new();
    let mut right_lines = Vec::new();
    let mut on_right = false;
    for line in body.lines() {
        if !on_right && line.trim() == "---" {
            on_right = true;
            continue;
        }
        if on_right {
            right_lines.push(line);
        } else {
            left_lines.push(line);
        }
    }
    (left_lines.join("\n"), right_lines.join("\n"))
}

pub fn analyze_inline_hex_diff(raw: &str) -> HexDiffResult {
    let (_dirs, body) = parse_hex_directives_and_body(raw);
    let (left_body, right_body) = split_inline_hexdiff_body(&body);
    let left = parse_hex_payload(&left_body);
    let right = parse_hex_payload(&right_body);
    compute_hex_diff_with_labels(&left, &right, "A".to_string(), "B".to_string(), false)
}

pub fn inspect_hex_selection(
    bytes: &[u8],
    offset: usize,
    endian: Endianness,
) -> HexSelectionInspection {
    inspect_byte_selection(bytes, offset, endian)
}

/// Summary of proofread findings inside all ```` ```hex ```` blocks of a Markdown document.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexProofreadFinding {
    pub line: usize,
    pub severity: String,
    pub title: String,
    pub detail: String,
}

/// Scan all ```` ```hex ```` fenced blocks in `markdown` for CRC failures, DSL errors,
/// missing bound structs, or field truncations (wired into Proofread Mode).
pub fn scan_markdown_hex_proofread<F>(
    markdown: &str,
    mut resolve_struct: F,
) -> Vec<HexProofreadFinding>
where
    F: FnMut(&str, Option<&str>, Option<Endianness>, Option<bool>) -> Option<StructLayoutIr>,
{
    let mut findings = Vec::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut idx = 0usize;

    while idx < lines.len() {
        let trimmed = lines[idx].trim_start();
        let fence_ch = if trimmed.starts_with("```") {
            '`'
        } else if trimmed.starts_with("~~~") {
            '~'
        } else {
            idx += 1;
            continue;
        };
        let fence_len = trimmed.chars().take_while(|&c| c == fence_ch).count();
        let info = trimmed[fence_len..].trim();
        let lang = info
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let start_line = idx + 1;
        idx += 1;

        let mut body_lines = Vec::new();
        while idx < lines.len() {
            let l_trim = lines[idx].trim_start();
            let close_len = l_trim.chars().take_while(|&c| c == fence_ch).count();
            if close_len >= fence_len && l_trim[close_len..].trim().is_empty() {
                idx += 1;
                break;
            }
            body_lines.push(lines[idx]);
            idx += 1;
        }

        if lang != "hex" {
            continue;
        }
        let body = body_lines.join("\n");
        let (dirs, payload) = parse_hex_directives_and_body(&body);
        // External `# file:` blocks are verified lazily when opened; check inline blocks here.
        if dirs.file.is_some() {
            continue;
        }
        let parsed = parse_hex_payload(&payload);
        let struct_ir = dirs.bind.as_ref().and_then(|b| {
            resolve_struct(
                &b.struct_name,
                b.from_file.as_deref(),
                b.endian.or(dirs.endian),
                b.packed,
            )
        });
        let total_bytes = parsed.bytes.len() as u64;
        let result = analyze_hex_data(
            dirs,
            parsed,
            HexSourceMeta {
                source_kind: HexSourceKind::Inline,
                total_bytes,
                binary_handle: None,
                file_offset: 0,
            },
            struct_ir.as_ref(),
            None,
        );

        for v in &result.verifications {
            match v.status {
                VerifyStatus::Fail => findings.push(HexProofreadFinding {
                    line: start_line,
                    severity: "error".to_string(),
                    title: format!("hex 块 {} 校验失败", v.algorithm),
                    detail: format!(
                        "计算值 {} 与报文目标值 {} 不一致（范围 {}..{}）",
                        v.computed_hex,
                        v.expected_hex.as_deref().unwrap_or("?"),
                        v.range_start,
                        v.range_end
                    ),
                }),
                VerifyStatus::Error => findings.push(HexProofreadFinding {
                    line: start_line,
                    severity: "warning".to_string(),
                    title: format!("hex 块 {} 校验配置无效", v.algorithm),
                    detail: v.message.clone().unwrap_or_default(),
                }),
                _ => {}
            }
        }

        for w in &result.warnings {
            findings.push(HexProofreadFinding {
                line: start_line,
                severity: "warning".to_string(),
                title: "hex 块结构解包告警".to_string(),
                detail: w.clone(),
            });
        }
    }

    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_markdown_hex_blocks_for_crc_and_dsl_issues() {
        let md = r#"
# Test

```hex
# verify: crc16-modbus range=0..-2 target=-2..
01 03 00 00 00 0A 00 00
```

```hex
# fields: u16le hdr; u8 payload[4];
AA 55 11
```
"#;
        let findings = scan_markdown_hex_proofread(md, |_, _, _, _| None);
        assert!(findings.iter().any(|f| f.severity == "error" && f.title.contains("crc16-modbus")));
        assert!(findings.iter().any(|f| f.severity == "warning" && f.detail.contains("payload")));
    }

    #[test]
    fn analyze_hex_data_omits_redundant_segments_and_inline_bytes_for_large_binaries() {
        let parsed = parse_external_file_bytes(vec![0xAA; 128], 0);
        assert!(parsed.segments.is_empty());
        let res = analyze_hex_data(
            HexDirectives::default(),
            parsed,
            HexSourceMeta {
                source_kind: HexSourceKind::ExternalBinary,
                total_bytes: (INLINE_HEX_BYTE_LIMIT + 1024) as u64,
                binary_handle: Some("bin-1".to_string()),
                file_offset: 0,
            },
            None,
            None,
        );
        assert!(res.inline_bytes.is_none());
        assert!(res.segments.is_empty());
        let json = serde_json::to_string(&res).unwrap();
        assert!(!json.contains("\"segments\""));
    }
}
