//! Directive header parsing and raw byte / C array / hexdump / Intel HEX input cleaning.

use crate::Endianness;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BindDirective {
    pub struct_name: String,
    pub from_file: Option<String>,
    pub endian: Option<Endianness>,
    pub packed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifyDirective {
    pub algorithm: String,
    pub range: String,
    pub target: Option<String>,
    pub endian: Option<Endianness>,
    pub custom_width: Option<u8>,
    pub custom_poly: Option<u32>,
    pub custom_init: Option<u32>,
    pub custom_refin: Option<bool>,
    pub custom_refout: Option<bool>,
    pub custom_xorout: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDirective {
    pub path: String,
    pub offset: Option<u64>,
    pub length: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexDirectives {
    pub bind: Option<BindDirective>,
    pub fields_dsl: Option<String>,
    pub verifies: Vec<VerifyDirective>,
    pub endian: Option<Endianness>,
    pub file: Option<FileDirective>,
    pub left_file: Option<String>,
    pub right_file: Option<String>,
    pub offset: Option<u64>,
    pub length: Option<usize>,
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AddressSegment {
    pub start_addr: u64,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedHexData {
    pub bytes: Vec<u8>,
    pub base_address: u64,
    pub segments: Vec<AddressSegment>,
    pub is_intel_hex: bool,
    pub warnings: Vec<String>,
}

/// Split directive `# ...` lines from payload lines. Supports multi-line `# fields:` continuations.
pub fn parse_hex_directives_and_body(raw: &str) -> (HexDirectives, String) {
    let mut dirs = HexDirectives::default();
    let mut body_lines: Vec<&str> = Vec::new();
    let mut fields_chunks: Vec<String> = Vec::new();
    let mut in_fields_continuation = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix('#') {
            let directive_str = rest.trim();
            if directive_str.is_empty() {
                in_fields_continuation = false;
                continue;
            }
            if let Some((kw, val)) = split_directive_kv(directive_str) {
                in_fields_continuation = false;
                match kw.as_str() {
                    "bind" => {
                        if let Some(bind) = parse_bind_directive(val) {
                            dirs.bind = Some(bind);
                        }
                    }
                    "fields" => {
                        if !val.trim().is_empty() {
                            fields_chunks.push(val.trim().to_string());
                        }
                        in_fields_continuation = true;
                    }
                    "verify" | "crc" => {
                        if let Some(v) = parse_verify_directive(val) {
                            dirs.verifies.push(v);
                        }
                    }
                    "endian" => {
                        dirs.endian = Some(Endianness::from_lossy(val));
                    }
                    "file" | "src" => {
                        if let Some(f) = parse_file_directive(val) {
                            dirs.file = Some(f);
                        }
                    }
                    "left" => {
                        let p = strip_quotes(val);
                        if !p.is_empty() {
                            dirs.left_file = Some(p);
                        }
                    }
                    "right" => {
                        let p = strip_quotes(val);
                        if !p.is_empty() {
                            dirs.right_file = Some(p);
                        }
                    }
                    "offset" => {
                        dirs.offset = parse_u64_auto(val);
                    }
                    "length" | "len" => {
                        dirs.length = parse_u64_auto(val).map(|n| n as usize);
                    }
                    "label" | "title" => {
                        let l = strip_quotes(val);
                        if !l.is_empty() {
                            dirs.label = Some(l);
                        }
                    }
                    _ => {
                        // Treat unknown `# ...` directly after `# fields:` as DSL continuation
                        // (e.g. `#   if cmd == 0x01 { ... }`), otherwise treat as harmless comment.
                        if !fields_chunks.is_empty() && looks_like_dsl_line(directive_str) {
                            fields_chunks.push(directive_str.to_string());
                            in_fields_continuation = true;
                        }
                    }
                }
            } else if in_fields_continuation {
                fields_chunks.push(directive_str.to_string());
            }
        } else {
            in_fields_continuation = false;
            body_lines.push(line);
        }
    }

    if !fields_chunks.is_empty() {
        dirs.fields_dsl = Some(fields_chunks.join("\n"));
    }
    if let Some(ref mut f) = dirs.file {
        if f.offset.is_none() {
            f.offset = dirs.offset;
        }
        if f.length.is_none() {
            f.length = dirs.length;
        }
    }
    (dirs, body_lines.join("\n"))
}

fn looks_like_dsl_line(s: &str) -> bool {
    let t = s.trim();
    t.starts_with("if ")
        || t.starts_with("if(")
        || t.starts_with("else")
        || t.starts_with("repeat")
        || t.starts_with("tlv")
        || t.starts_with('}')
        || t.contains(';')
        || t.contains('{')
}

fn split_directive_kv(s: &str) -> Option<(String, &str)> {
    let colon = s.find(':')?;
    let kw = s[..colon].trim();
    if kw.is_empty() || !kw.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    Some((kw.to_ascii_lowercase(), s[colon + 1..].trim()))
}

fn strip_quotes(s: &str) -> String {
    s.trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim()
        .to_string()
}

pub fn parse_u64_auto(raw: &str) -> Option<u64> {
    let s = raw.trim().replace('_', "");
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u64::from_str_radix(hex, 16).ok()
    } else if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
        u64::from_str_radix(bin, 2).ok()
    } else {
        s.parse::<u64>().ok()
    }
}

fn parse_bind_directive(val: &str) -> Option<BindDirective> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Extract optional parenthesized option list: `struct FrameHeader (from: a.h, endian: le, packed: true)`
    let (head_part, opts_part) = if let Some(open) = trimmed.find('(') {
        let close = trimmed.rfind(')').unwrap_or(trimmed.len());
        (&trimmed[..open], Some(&trimmed[open + 1..close]))
    } else {
        (trimmed, None)
    };

    let mut tokens = head_part.split_whitespace().peekable();
    if tokens
        .peek()
        .is_some_and(|t| t.eq_ignore_ascii_case("struct"))
    {
        tokens.next();
    }
    let struct_name = tokens.next()?.trim_end_matches([',', ';']).to_string();
    if struct_name.is_empty() {
        return None;
    }

    let mut from_file = None;
    let mut endian = None;
    let mut packed = None;

    let mut apply_opt = |k: &str, v: &str| {
        let v_clean = strip_quotes(v);
        match k.to_ascii_lowercase().as_str() {
            "from" | "file" | "header" => {
                if !v_clean.is_empty() {
                    from_file = Some(v_clean);
                }
            }
            "endian" => {
                endian = Some(Endianness::from_lossy(&v_clean));
            }
            "packed" => {
                packed = Some(matches!(
                    v_clean.to_ascii_lowercase().as_str(),
                    "true" | "1" | "yes"
                ));
            }
            _ => {}
        }
    };

    // Inline key=val pairs after struct name
    for tok in tokens {
        if let Some((k, v)) = tok.split_once('=').or_else(|| tok.split_once(':')) {
            apply_opt(k.trim(), v.trim().trim_end_matches(','));
        }
    }

    if let Some(opts) = opts_part {
        for item in opts.split(',') {
            let item = item.trim();
            if let Some((k, v)) = item.split_once(':').or_else(|| item.split_once('=')) {
                apply_opt(k.trim(), v.trim());
            }
        }
    }

    Some(BindDirective {
        struct_name,
        from_file,
        endian,
        packed,
    })
}

fn parse_verify_directive(val: &str) -> Option<VerifyDirective> {
    let mut parts = val.split_whitespace();
    let algo = parts.next()?.trim().to_ascii_lowercase();
    if algo.is_empty() {
        return None;
    }

    let mut range = "0..-2".to_string();
    let mut range_set = false;
    let mut target: Option<String> = None;
    let mut endian: Option<Endianness> = None;
    let mut custom_width: Option<u8> = None;
    let mut custom_poly: Option<u32> = None;
    let mut custom_init: Option<u32> = None;
    let mut custom_refin: Option<bool> = None;
    let mut custom_refout: Option<bool> = None;
    let mut custom_xorout: Option<u32> = None;

    for tok in parts {
        let tok = tok.trim_end_matches([',', ';']);
        let Some((k, v)) = tok.split_once('=').or_else(|| tok.split_once(':')) else {
            continue;
        };
        match k.to_ascii_lowercase().as_str() {
            "range" => {
                range = v.to_string();
                range_set = true;
            }
            "target" | "expect" => {
                target = Some(v.to_string());
            }
            "endian" => {
                endian = Some(Endianness::from_lossy(v));
            }
            "width" | "bits" => {
                custom_width = v.parse::<u8>().ok();
            }
            "poly" => {
                custom_poly = parse_u64_auto(v).map(|n| n as u32);
            }
            "init" => {
                custom_init = parse_u64_auto(v).map(|n| n as u32);
            }
            "refin" => {
                custom_refin = Some(matches!(v.to_ascii_lowercase().as_str(), "true" | "1"));
            }
            "refout" => {
                custom_refout = Some(matches!(v.to_ascii_lowercase().as_str(), "true" | "1"));
            }
            "xorout" => {
                custom_xorout = parse_u64_auto(v).map(|n| n as u32);
            }
            _ => {}
        }
    }

    if !range_set {
        // Default range based on checksum width
        let width_bytes = match algo.as_str() {
            a if a.starts_with("crc8") || a == "sum8" || a == "xor8" => 1,
            a if a.starts_with("crc32") => 4,
            "custom" => match custom_width.unwrap_or(16) {
                8 => 1,
                32 => 4,
                _ => 2,
            },
            _ => 2,
        };
        range = format!("0..-{width_bytes}");
        if target.is_none() {
            target = Some(format!("-{width_bytes}.."));
        }
    }

    Some(VerifyDirective {
        algorithm: algo,
        range,
        target,
        endian,
        custom_width,
        custom_poly,
        custom_init,
        custom_refin,
        custom_refout,
        custom_xorout,
    })
}

fn parse_file_directive(val: &str) -> Option<FileDirective> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Support quoted paths with spaces: `# file: "path with space.bin" offset=0x10 length=256`
    let (path, rest) = if let Some(after_q) = trimmed.strip_prefix('"') {
        if let Some(end_q) = after_q.find('"') {
            (after_q[..end_q].to_string(), &after_q[end_q + 1..])
        } else {
            (after_q.to_string(), "")
        }
    } else if let Some(idx) = trimmed.find(char::is_whitespace) {
        (trimmed[..idx].to_string(), &trimmed[idx..])
    } else {
        (trimmed.to_string(), "")
    };

    let mut offset = None;
    let mut length = None;
    for tok in rest.split_whitespace() {
        if let Some((k, v)) = tok.split_once('=').or_else(|| tok.split_once(':')) {
            match k.to_ascii_lowercase().as_str() {
                "offset" => offset = parse_u64_auto(v),
                "length" | "len" => length = parse_u64_auto(v).map(|n| n as usize),
                _ => {}
            }
        }
    }
    if path.is_empty() {
        return None;
    }
    Some(FileDirective {
        path,
        offset,
        length,
    })
}

/// Detect and parse Intel HEX text into sorted contiguous address segments.
pub fn try_parse_intel_hex(raw: &str) -> Option<ParsedHexData> {
    let non_empty: Vec<&str> = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    if non_empty.is_empty() || !non_empty.iter().all(|l| l.starts_with(':')) {
        return None;
    }

    let joined = non_empty.join("\n");
    let reader = ihex::Reader::new(&joined);
    let mut upper_linear: u64 = 0;
    let mut upper_segment: u64 = 0;
    let mut addr_map: BTreeMap<u64, u8> = BTreeMap::new();
    let mut warnings = Vec::new();
    let mut saw_record = false;

    for rec in reader {
        match rec {
            Ok(ihex::Record::Data { offset, value }) => {
                saw_record = true;
                let base = upper_linear + upper_segment + u64::from(offset);
                for (idx, b) in value.into_iter().enumerate() {
                    addr_map.insert(base + idx as u64, b);
                }
            }
            Ok(ihex::Record::ExtendedLinearAddress(hi)) => {
                saw_record = true;
                upper_linear = u64::from(hi) << 16;
                upper_segment = 0;
            }
            Ok(ihex::Record::ExtendedSegmentAddress(seg)) => {
                saw_record = true;
                upper_segment = u64::from(seg) << 4;
                upper_linear = 0;
            }
            Ok(ihex::Record::EndOfFile) => {
                saw_record = true;
                break;
            }
            Ok(_) => {
                saw_record = true;
            }
            Err(e) => {
                warnings.push(format!("Intel HEX 记录解析异常：{e}"));
                if !saw_record {
                    return None;
                }
            }
        }
    }

    if !saw_record {
        return None;
    }

    let mut segments: Vec<AddressSegment> = Vec::new();
    for (addr, byte) in addr_map {
        if let Some(last) = segments.last_mut() {
            if last.start_addr + last.bytes.len() as u64 == addr {
                last.bytes.push(byte);
                continue;
            }
        }
        segments.push(AddressSegment {
            start_addr: addr,
            bytes: vec![byte],
        });
    }

    let base_address = segments.first().map(|s| s.start_addr).unwrap_or(0);
    let mut flat = Vec::new();
    for seg in &segments {
        flat.extend_from_slice(&seg.bytes);
    }

    Some(ParsedHexData {
        bytes: flat,
        base_address,
        segments,
        is_intel_hex: true,
        warnings,
    })
}

/// Strip C comments (`// ...` and `/* ... */`) from raw text before tokenizing hex bytes.
fn strip_c_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
        } else {
            out.push(bytes[i] as char);
            i += 1;
        }
    }
    out
}

/// Strip optional hexdump line prefix (`00000010:` / `0x0010:`) and trailing ASCII gutter (`|....|`).
fn clean_hexdump_line(line: &str) -> (&str, Option<u64>) {
    let mut s = line.trim();
    let mut line_addr: Option<u64> = None;

    // Leading offset like `00000000:` or `0x08000000:`
    if let Some(colon) = s.find(':') {
        let prefix = s[..colon].trim();
        let hex_part = prefix
            .strip_prefix("0x")
            .or_else(|| prefix.strip_prefix("0X"))
            .unwrap_or(prefix);
        if hex_part.len() >= 4
            && hex_part.len() <= 16
            && hex_part.chars().all(|c| c.is_ascii_hexdigit())
        {
            line_addr = u64::from_str_radix(hex_part, 16).ok();
            s = s[colon + 1..].trim();
        }
    }

    // Trailing ASCII pipe column `|....|`
    if let Some(pipe_start) = s.find('|') {
        if s.ends_with('|') && pipe_start > 0 {
            s = s[..pipe_start].trim_end();
        }
    }

    // Trailing double-space ASCII gutter in classic `xxd` / `hexdump` (only when a leading address was present)
    if line_addr.is_some() {
        if let Some(idx) = s.rfind("  ") {
            let tail = s[idx..].trim();
            if idx >= 16
                && !tail.is_empty()
                && !tail.split_whitespace().all(|t| {
                    let h = t
                        .trim_end_matches([',', ';'])
                        .strip_prefix("0x")
                        .or_else(|| t.trim_end_matches([',', ';']).strip_prefix("0X"))
                        .unwrap_or(t.trim_end_matches([',', ';']));
                    !h.is_empty() && h.len() <= 2 && h.chars().all(|c| c.is_ascii_hexdigit())
                })
            {
                s = s[..idx].trim_end();
            }
        }
    }

    (s, line_addr)
}

/// Parse inline hex text (plain hex, comma/colon-separated, C array, hexdump, or Intel HEX).
pub fn parse_hex_payload(raw_body: &str) -> ParsedHexData {
    if let Some(ihex_parsed) = try_parse_intel_hex(raw_body) {
        return ihex_parsed;
    }

    let no_comments = strip_c_comments(raw_body);
    let mut bytes = Vec::new();
    let mut warnings = Vec::new();
    let mut base_address: Option<u64> = None;

    // If the body contains C array braces `{ ... }`, extract inside braces so `const uint8_t buf[] =` doesn't pollute.
    let effective = if let (Some(open), Some(close)) = (no_comments.find('{'), no_comments.rfind('}')) {
        if open < close {
            &no_comments[open + 1..close]
        } else {
            &no_comments
        }
    } else {
        &no_comments
    };

    for line in effective.lines() {
        let (cleaned, addr) = clean_hexdump_line(line);
        if base_address.is_none() {
            if let Some(a) = addr {
                base_address = Some(a);
            }
        }
        for raw_tok in cleaned.split(|c: char| {
            c.is_whitespace() || matches!(c, ',' | ';' | ':' | '[' | ']' | '{' | '}' | '(' | ')')
        }) {
            let tok = raw_tok.trim();
            if tok.is_empty() {
                continue;
            }
            let hex_str = tok
                .strip_prefix("0x")
                .or_else(|| tok.strip_prefix("0X"))
                .unwrap_or(tok);
            let hex_str = hex_str
                .trim_end_matches(['u', 'U', 'l', 'L']);
            if hex_str.is_empty() || !hex_str.chars().all(|c| c.is_ascii_hexdigit()) {
                continue;
            }
            if hex_str.len() == 2
                || (hex_str.len() == 1 && (tok.starts_with("0x") || tok.starts_with("0X")))
            {
                if let Ok(b) = u8::from_str_radix(hex_str, 16) {
                    bytes.push(b);
                }
            } else if hex_str.len() % 2 == 0 {
                // Contiguous hex string such as `AA55000C`
                let mut i = 0;
                while i + 2 <= hex_str.len() {
                    if let Ok(b) = u8::from_str_radix(&hex_str[i..i + 2], 16) {
                        bytes.push(b);
                    }
                    i += 2;
                }
            } else {
                warnings.push(format!("忽略奇数长度十六进制片段：{tok}"));
            }
        }
    }

    let base_addr = base_address.unwrap_or(0);
    let segments = if bytes.is_empty() {
        Vec::new()
    } else {
        vec![AddressSegment {
            start_addr: base_addr,
            bytes: bytes.clone(),
        }]
    };

    ParsedHexData {
        bytes,
        base_address: base_addr,
        segments,
        is_intel_hex: false,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_directives_and_multiline_fields() {
        let raw = r#"
# bind: struct FrameHeader (from: include/protocol.h, endian: be, packed: true)
# fields: u16le head; u8 len;
#   u8 payload[len];
#   u16le crc;
# verify: crc16-modbus range=0..-2 target=-2..
AA 55 02 11 22 33 44
"#;
        let (dirs, body) = parse_hex_directives_and_body(raw);
        let bind = dirs.bind.unwrap();
        assert_eq!(bind.struct_name, "FrameHeader");
        assert_eq!(bind.from_file.as_deref(), Some("include/protocol.h"));
        assert_eq!(bind.endian, Some(Endianness::Big));
        assert_eq!(bind.packed, Some(true));
        assert!(dirs.fields_dsl.as_deref().unwrap().contains("payload[len]"));
        assert_eq!(dirs.verifies.len(), 1);
        assert_eq!(dirs.verifies[0].algorithm, "crc16-modbus");

        let data = parse_hex_payload(&body);
        assert_eq!(data.bytes, vec![0xAA, 0x55, 0x02, 0x11, 0x22, 0x33, 0x44]);
    }

    #[test]
    fn parses_c_array_and_hexdump_and_intel_hex() {
        let c_arr = "const uint8_t frame[] = { 0xAA, 0x55, /* hdr */ 0x00, 0x0C }; // ok";
        assert_eq!(parse_hex_payload(c_arr).bytes, vec![0xAA, 0x55, 0x00, 0x0C]);

        let dump = "00000100: 48 65 6C 6C 6F  |Hello|";
        let parsed_dump = parse_hex_payload(dump);
        assert_eq!(parsed_dump.base_address, 0x100);
        assert_eq!(parsed_dump.bytes, b"Hello");

        // Intel HEX: :04000000DEADBEEFC4 + EOF (checksum = -(04+DE+AD+BE+EF) mod 256 = 0xC4)
        let ihex_str = ":04000000DEADBEEFC4\n:00000001FF\n";
        let parsed_ihex = parse_hex_payload(ihex_str);
        assert!(parsed_ihex.is_intel_hex);
        assert_eq!(parsed_ihex.bytes, vec![0xDE, 0xAD, 0xBE, 0xEF]);
    }
}
