//! `reg` and `regdiff` Markdown block parser, reverse bitfield decoder, and diff engine.

use crate::svd::{format_reg_hex, SvdAccess, SvdEnumValue, SvdField, SvdRegister, SvdRegistry};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecodedBitField {
    pub name: String,
    pub bit_offset: u32,
    pub bit_width: u32,
    pub value: u64,
    pub value_hex: String,
    pub reset_value: Option<u64>,
    pub changed_from_reset: bool,
    pub access: SvdAccess,
    pub description: Option<String>,
    pub enum_label: Option<String>,
    pub enum_description: Option<String>,
    pub enumerated_values: Vec<SvdEnumValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecodedRegisterEntry {
    pub query: String,
    pub peripheral: Option<String>,
    pub register_name: String,
    pub chip_name: Option<String>,
    pub address_hex: Option<String>,
    pub description: Option<String>,
    pub size_bits: u32,
    pub value: u64,
    pub value_hex: String,
    pub reset_value: Option<u64>,
    pub reset_hex: Option<String>,
    pub access: SvdAccess,
    pub from_svd: bool,
    pub fields: Vec<DecodedBitField>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegBlockResult {
    pub svd_hint: Option<String>,
    pub entries: Vec<DecodedRegisterEntry>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegDiffField {
    pub name: String,
    pub bit_offset: u32,
    pub bit_width: u32,
    pub expect_value: u64,
    pub actual_value: u64,
    pub expect_hex: String,
    pub actual_hex: String,
    pub expect_enum: Option<String>,
    pub actual_enum: Option<String>,
    pub changed: bool,
    pub access: SvdAccess,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegDiffResult {
    pub query: String,
    pub peripheral: Option<String>,
    pub register_name: String,
    pub chip_name: Option<String>,
    pub address_hex: Option<String>,
    pub description: Option<String>,
    pub size_bits: u32,
    pub expect_value: u64,
    pub actual_value: u64,
    pub diff_mask: u64,
    pub expect_hex: String,
    pub actual_hex: String,
    pub diff_hex: String,
    pub from_svd: bool,
    pub changed_bit_count: u32,
    pub fields: Vec<RegDiffField>,
    pub warnings: Vec<String>,
}

/// Evaluate simple C constant bit expressions like `0x200C`, `0b1010`, `(1 << 13) | (1 << 3)`.
pub fn eval_bit_expr(raw: &str) -> Option<u64> {
    let tokens = tokenize_expr(raw)?;
    let mut pos = 0usize;
    let val = parse_or(&tokens, &mut pos)?;
    if pos == tokens.len() {
        Some(val)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExprTok {
    Num(u64),
    Pipe,
    Caret,
    Amp,
    Shl,
    Shr,
    Plus,
    Minus,
    Tilde,
    LParen,
    RParen,
}

fn tokenize_expr(raw: &str) -> Option<Vec<ExprTok>> {
    let mut out = Vec::new();
    let b = raw.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b[i] == b'/' && i + 1 < b.len() && b[i + 1] == b'/' {
            break;
        }
        if i + 1 < b.len() {
            if b[i] == b'<' && b[i + 1] == b'<' {
                out.push(ExprTok::Shl);
                i += 2;
                continue;
            }
            if b[i] == b'>' && b[i + 1] == b'>' {
                out.push(ExprTok::Shr);
                i += 2;
                continue;
            }
        }
        match b[i] {
            b'|' => {
                out.push(ExprTok::Pipe);
                i += 1;
            }
            b'^' => {
                out.push(ExprTok::Caret);
                i += 1;
            }
            b'&' => {
                out.push(ExprTok::Amp);
                i += 1;
            }
            b'+' => {
                out.push(ExprTok::Plus);
                i += 1;
            }
            b'-' => {
                out.push(ExprTok::Minus);
                i += 1;
            }
            b'~' => {
                out.push(ExprTok::Tilde);
                i += 1;
            }
            b'(' => {
                out.push(ExprTok::LParen);
                i += 1;
            }
            b')' => {
                out.push(ExprTok::RParen);
                i += 1;
            }
            c if c.is_ascii_digit() => {
                let start = i;
                while i < b.len()
                    && (b[i].is_ascii_alphanumeric() || b[i] == b'_')
                {
                    i += 1;
                }
                let s = raw[start..i]
                    .replace('_', "")
                    .trim_end_matches(['u', 'U', 'l', 'L'])
                    .to_string();
                let n = if let Some(h) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
                    u64::from_str_radix(h, 16).ok()?
                } else if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
                    u64::from_str_radix(bin, 2).ok()?
                } else {
                    s.parse::<u64>().ok()?
                };
                out.push(ExprTok::Num(n));
            }
            _ => return None,
        }
    }
    (!out.is_empty()).then_some(out)
}

fn parse_or(toks: &[ExprTok], pos: &mut usize) -> Option<u64> {
    let mut lhs = parse_xor(toks, pos)?;
    while toks.get(*pos) == Some(&ExprTok::Pipe) {
        *pos += 1;
        lhs |= parse_xor(toks, pos)?;
    }
    Some(lhs)
}

fn parse_xor(toks: &[ExprTok], pos: &mut usize) -> Option<u64> {
    let mut lhs = parse_and(toks, pos)?;
    while toks.get(*pos) == Some(&ExprTok::Caret) {
        *pos += 1;
        lhs ^= parse_and(toks, pos)?;
    }
    Some(lhs)
}

fn parse_and(toks: &[ExprTok], pos: &mut usize) -> Option<u64> {
    let mut lhs = parse_shift(toks, pos)?;
    while toks.get(*pos) == Some(&ExprTok::Amp) {
        *pos += 1;
        lhs &= parse_shift(toks, pos)?;
    }
    Some(lhs)
}

fn parse_shift(toks: &[ExprTok], pos: &mut usize) -> Option<u64> {
    let mut lhs = parse_add(toks, pos)?;
    loop {
        match toks.get(*pos) {
            Some(ExprTok::Shl) => {
                *pos += 1;
                let rhs = parse_add(toks, pos)?;
                lhs = lhs.wrapping_shl((rhs as u32) & 63);
            }
            Some(ExprTok::Shr) => {
                *pos += 1;
                let rhs = parse_add(toks, pos)?;
                lhs = lhs.wrapping_shr((rhs as u32) & 63);
            }
            _ => break,
        }
    }
    Some(lhs)
}

fn parse_add(toks: &[ExprTok], pos: &mut usize) -> Option<u64> {
    let mut lhs = parse_unary(toks, pos)?;
    loop {
        match toks.get(*pos) {
            Some(ExprTok::Plus) => {
                *pos += 1;
                lhs = lhs.wrapping_add(parse_unary(toks, pos)?);
            }
            Some(ExprTok::Minus) => {
                *pos += 1;
                lhs = lhs.wrapping_sub(parse_unary(toks, pos)?);
            }
            _ => break,
        }
    }
    Some(lhs)
}

fn parse_unary(toks: &[ExprTok], pos: &mut usize) -> Option<u64> {
    match toks.get(*pos) {
        Some(ExprTok::Tilde) => {
            *pos += 1;
            Some(!parse_unary(toks, pos)?)
        }
        Some(ExprTok::LParen) => {
            *pos += 1;
            let inner = parse_or(toks, pos)?;
            if toks.get(*pos) != Some(&ExprTok::RParen) {
                return None;
            }
            *pos += 1;
            Some(inner)
        }
        Some(ExprTok::Num(n)) => {
            *pos += 1;
            Some(*n)
        }
        _ => None,
    }
}

/// Parse manual bitfield fallback syntax:
/// `[13] UE: USART enable` or `[5:4] MODE: Operating mode` or `[3..2] SPEED: Output speed`
fn parse_manual_field_line(line: &str) -> Option<SvdField> {
    let t = line.trim();
    let after_open = t.strip_prefix('[')?;
    let close = after_open.find(']')?;
    let range_str = after_open[..close].trim();
    let rest = after_open[close + 1..].trim();
    if rest.is_empty() {
        return None;
    }

    let (lsb, msb) = if let Some((a, b)) = range_str
        .split_once(':')
        .or_else(|| range_str.split_once(".."))
    {
        let na = a.trim().parse::<u32>().ok()?;
        let nb = b.trim().parse::<u32>().ok()?;
        if na <= nb { (na, nb) } else { (nb, na) }
    } else {
        let n = range_str.parse::<u32>().ok()?;
        (n, n)
    };

    let (name_raw, desc_opt) = if let Some((n, d)) = rest.split_once(':') {
        (n.trim(), Some(d.trim().to_string()).filter(|s| !s.is_empty()))
    } else if let Some((n, d)) = rest.split_once(char::is_whitespace) {
        (n.trim(), Some(d.trim().to_string()).filter(|s| !s.is_empty()))
    } else {
        (rest, None)
    };
    if name_raw.is_empty() {
        return None;
    }

    Some(SvdField {
        name: name_raw.to_string(),
        bit_offset: lsb,
        bit_width: msb.saturating_sub(lsb) + 1,
        description: desc_opt,
        access: Some(SvdAccess::ReadWrite),
        enumerated_values: Vec::new(),
    })
}

fn extract_field_val(reg_val: u64, offset: u32, width: u32) -> u64 {
    if width == 0 || offset >= 64 {
        return 0;
    }
    let mask = if width >= 64 {
        u64::MAX
    } else {
        (1u64 << width) - 1
    };
    (reg_val >> offset) & mask
}

fn decode_fields_against(
    fields: &[SvdField],
    reg_val: u64,
    reset_val: Option<u64>,
    default_access: SvdAccess,
) -> Vec<DecodedBitField> {
    fields
        .iter()
        .map(|f| {
            let val = extract_field_val(reg_val, f.bit_offset, f.bit_width);
            let r_val = reset_val.map(|rv| extract_field_val(rv, f.bit_offset, f.bit_width));
            let matched_enum = f.enumerated_values.iter().find(|e| e.value == val);
            DecodedBitField {
                name: f.name.clone(),
                bit_offset: f.bit_offset,
                bit_width: f.bit_width,
                value: val,
                value_hex: format!("0x{val:X}"),
                reset_value: r_val,
                changed_from_reset: r_val.is_some_and(|rv| rv != val),
                access: f.access.unwrap_or(default_access),
                description: f.description.clone(),
                enum_label: matched_enum.map(|e| e.name.clone()),
                enum_description: matched_enum.and_then(|e| e.description.clone()),
                enumerated_values: f.enumerated_values.clone(),
            }
        })
        .collect()
}

fn split_query_parts(query: &str) -> (Option<String>, String) {
    if let Some((p, r)) = query.rsplit_once("->").or_else(|| query.rsplit_once('.')) {
        (Some(p.trim().to_string()), r.trim().to_string())
    } else {
        (None, query.trim().to_string())
    }
}

/// Parse and decode a ```` ```reg ```` Markdown block against the loaded `SvdRegistry`
/// (with seamless fallback to manual `[bit] NAME: desc` declarations when no SVD matches).
pub fn decode_reg_block(raw: &str, registry: &SvdRegistry) -> RegBlockResult {
    let mut svd_hint: Option<String> = None;
    let mut width_override: Option<u32> = None;
    let mut warnings = Vec::new();

    struct PendingEntry {
        query: String,
        value: u64,
        manual_fields: Vec<SvdField>,
    }

    let mut pending: Vec<PendingEntry> = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix('#') {
            if let Some((k, v)) = rest.split_once(':') {
                match k.trim().to_ascii_lowercase().as_str() {
                    "svd" | "chip" => {
                        let s = v.trim().trim_matches('"').trim_matches('\'');
                        if !s.is_empty() {
                            svd_hint = Some(s.to_string());
                        }
                    }
                    "width" | "bits" => {
                        if let Ok(w) = v.trim().parse::<u32>() {
                            if matches!(w, 8 | 16 | 32 | 64) {
                                width_override = Some(w);
                            }
                        }
                    }
                    _ => {}
                }
            }
            continue;
        }

        if let Some(mf) = parse_manual_field_line(trimmed) {
            if let Some(last) = pending.last_mut() {
                last.manual_fields.push(mf);
            } else {
                pending.push(PendingEntry {
                    query: "REG".to_string(),
                    value: 0,
                    manual_fields: vec![mf],
                });
            }
            continue;
        }

        if let Some((lhs, rhs)) = trimmed.split_once('=') {
            let query = lhs.trim().to_string();
            let rhs_clean = rhs.trim().trim_end_matches(';');
            match eval_bit_expr(rhs_clean) {
                Some(val) => pending.push(PendingEntry {
                    query,
                    value: val,
                    manual_fields: Vec::new(),
                }),
                None => warnings.push(format!("无法求值寄存器表达式：{trimmed}")),
            }
        } else {
            // Standalone register name (shows reset value from SVD)
            pending.push(PendingEntry {
                query: trimmed.trim_end_matches(';').to_string(),
                value: 0,
                manual_fields: Vec::new(),
            });
        }
    }

    let mut entries = Vec::with_capacity(pending.len());
    for mut item in pending {
        let mut entry_warns = Vec::new();
        if let Some(hit) = registry.lookup(&item.query, svd_hint.as_deref()) {
            let r: &SvdRegister = &hit.register;
            let size_bits = width_override.unwrap_or(r.size_bits);
            let mut fields = r.fields.clone();
            if fields.is_empty() && !item.manual_fields.is_empty() {
                item.manual_fields
                    .sort_by_key(|a| std::cmp::Reverse(a.bit_offset));
                fields = item.manual_fields;
            }
            let decoded =
                decode_fields_against(&fields, item.value, Some(r.reset_value), r.access);
            entries.push(DecodedRegisterEntry {
                query: item.query,
                peripheral: Some(hit.peripheral),
                register_name: r.name.clone(),
                chip_name: Some(hit.chip_name),
                address_hex: Some(hit.address_hex),
                description: r.description.clone(),
                size_bits,
                value: item.value,
                value_hex: format_reg_hex(item.value, size_bits),
                reset_value: Some(r.reset_value),
                reset_hex: Some(hit.reset_hex),
                access: r.access,
                from_svd: true,
                fields: decoded,
                warnings: entry_warns,
            });
        } else {
            let (periph, rname) = split_query_parts(&item.query);
            let size_bits = width_override.unwrap_or(32);
            item.manual_fields
                .sort_by_key(|a| std::cmp::Reverse(a.bit_offset));
            if item.manual_fields.is_empty() {
                if registry.is_empty() {
                    entry_warns.push(
                        "未加载 .svd 文件：可在工作区配置 svdPaths、通过状态栏挂载 .svd，或在块内用 `[13] UE: 描述` 手工定义位域"
                            .to_string(),
                    );
                } else {
                    entry_warns.push(format!("在已加载 SVD 中未找到寄存器：{}", item.query));
                }
            }
            let decoded =
                decode_fields_against(&item.manual_fields, item.value, None, SvdAccess::ReadWrite);
            entries.push(DecodedRegisterEntry {
                query: item.query,
                peripheral: periph,
                register_name: rname,
                chip_name: None,
                address_hex: None,
                description: None,
                size_bits,
                value: item.value,
                value_hex: format_reg_hex(item.value, size_bits),
                reset_value: None,
                reset_hex: None,
                access: SvdAccess::ReadWrite,
                from_svd: false,
                fields: decoded,
                warnings: entry_warns,
            });
        }
    }

    RegBlockResult {
        svd_hint,
        entries,
        warnings,
    }
}

/// Parse and compare a ```` ```regdiff ```` block (`expect:` vs `actual:`).
pub fn decode_reg_diff_block(raw: &str, registry: &SvdRegistry) -> RegDiffResult {
    let mut svd_hint: Option<String> = None;
    let mut width_override: Option<u32> = None;
    let mut query = String::new();
    let mut expect_val: Option<u64> = None;
    let mut actual_val: Option<u64> = None;
    let mut manual_fields = Vec::new();
    let mut warnings = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix('#') {
            if let Some((k, v)) = rest.split_once(':') {
                match k.trim().to_ascii_lowercase().as_str() {
                    "svd" | "chip" => {
                        let s = v.trim().trim_matches('"').trim_matches('\'');
                        if !s.is_empty() {
                            svd_hint = Some(s.to_string());
                        }
                    }
                    "width" | "bits" => {
                        if let Ok(w) = v.trim().parse::<u32>() {
                            if matches!(w, 8 | 16 | 32 | 64) {
                                width_override = Some(w);
                            }
                        }
                    }
                    _ => {}
                }
            }
            continue;
        }

        if let Some(mf) = parse_manual_field_line(trimmed) {
            manual_fields.push(mf);
            continue;
        }

        if let Some((k, v)) = trimmed.split_once(':').or_else(|| trimmed.split_once('=')) {
            let key = k.trim().to_ascii_lowercase();
            let val_s = v.trim().trim_end_matches(';');
            match key.as_str() {
                "expect" | "expected" | "ref" | "target" => {
                    if let Some(n) = eval_bit_expr(val_s) {
                        expect_val = Some(n);
                    } else {
                        warnings.push(format!("无法解析 expect 数值：{val_s}"));
                    }
                    continue;
                }
                "actual" | "measured" | "read" | "got" => {
                    if let Some(n) = eval_bit_expr(val_s) {
                        actual_val = Some(n);
                    } else {
                        warnings.push(format!("无法解析 actual 数值：{val_s}"));
                    }
                    continue;
                }
                "reg" | "register" => {
                    query = val_s.to_string();
                    continue;
                }
                _ => {}
            }
        }

        if query.is_empty() {
            query = trimmed.trim_end_matches(';').to_string();
        }
    }

    if query.is_empty() {
        query = "REG".to_string();
    }
    let expect = expect_val.unwrap_or(0);
    let actual = actual_val.unwrap_or(0);
    let diff_mask = expect ^ actual;

    let hit = registry.lookup(&query, svd_hint.as_deref());
    let (periph, rname, chip_name, address_hex, description, size_bits, from_svd, base_fields, default_access) =
        if let Some(h) = hit {
            let r = h.register;
            let sz = width_override.unwrap_or(r.size_bits);
            (
                Some(h.peripheral),
                r.name,
                Some(h.chip_name),
                Some(h.address_hex),
                r.description,
                sz,
                true,
                r.fields,
                r.access,
            )
        } else {
            let (p, rn) = split_query_parts(&query);
            manual_fields.sort_by_key(|a| std::cmp::Reverse(a.bit_offset));
            if manual_fields.is_empty() && !registry.is_empty() {
                warnings.push(format!("在已加载 SVD 中未找到寄存器：{query}"));
            }
            (
                p,
                rn,
                None,
                None,
                None,
                width_override.unwrap_or(32),
                false,
                manual_fields,
                SvdAccess::ReadWrite,
            )
        };

    let mask_width = if size_bits >= 64 {
        u64::MAX
    } else {
        (1u64 << size_bits) - 1
    };
    let masked_diff = diff_mask & mask_width;

    let fields = base_fields
        .iter()
        .map(|f| {
            let ev = extract_field_val(expect, f.bit_offset, f.bit_width);
            let av = extract_field_val(actual, f.bit_offset, f.bit_width);
            RegDiffField {
                name: f.name.clone(),
                bit_offset: f.bit_offset,
                bit_width: f.bit_width,
                expect_value: ev,
                actual_value: av,
                expect_hex: format!("0x{ev:X}"),
                actual_hex: format!("0x{av:X}"),
                expect_enum: f
                    .enumerated_values
                    .iter()
                    .find(|e| e.value == ev)
                    .map(|e| e.name.clone()),
                actual_enum: f
                    .enumerated_values
                    .iter()
                    .find(|e| e.value == av)
                    .map(|e| e.name.clone()),
                changed: ev != av,
                access: f.access.unwrap_or(default_access),
                description: f.description.clone(),
            }
        })
        .collect();

    RegDiffResult {
        query,
        peripheral: periph,
        register_name: rname,
        chip_name,
        address_hex,
        description,
        size_bits,
        expect_value: expect,
        actual_value: actual,
        diff_mask: masked_diff,
        expect_hex: format_reg_hex(expect, size_bits),
        actual_hex: format_reg_hex(actual, size_bits),
        diff_hex: format_reg_hex(masked_diff, size_bits),
        from_svd,
        changed_bit_count: masked_diff.count_ones(),
        fields,
        warnings,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegProofreadFinding {
    pub line: usize,
    pub severity: String,
    pub title: String,
    pub detail: String,
}

/// Scan Markdown ```` ```reg ```` and ```` ```regdiff ```` blocks for Proofread Mode.
pub fn scan_markdown_reg_proofread(
    markdown: &str,
    registry: &SvdRegistry,
) -> Vec<RegProofreadFinding> {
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
        let lang = trimmed[fence_len..]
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

        if lang == "reg" {
            let res = decode_reg_block(&body_lines.join("\n"), registry);
            for entry in &res.entries {
                if !entry.from_svd && entry.fields.is_empty() && !registry.is_empty() {
                    findings.push(RegProofreadFinding {
                        line: start_line,
                        severity: "warning".to_string(),
                        title: format!("SVD 未命中寄存器：{}", entry.query),
                        detail: "请检查寄存器名拼写、活跃芯片切换或补齐手工位域定义。".to_string(),
                    });
                }
            }
        } else if lang == "regdiff" {
            let res = decode_reg_diff_block(&body_lines.join("\n"), registry);
            if !res.from_svd && res.fields.is_empty() && !registry.is_empty() {
                findings.push(RegProofreadFinding {
                    line: start_line,
                    severity: "warning".to_string(),
                    title: format!("SVD 未命中对比寄存器：{}", res.query),
                    detail: "请检查寄存器名或切换对应芯片的 .svd 文件。".to_string(),
                });
            }
            if res.changed_bit_count > 0 {
                let changed_names: Vec<String> = res
                    .fields
                    .iter()
                    .filter(|f| f.changed)
                    .map(|f| format!("{}: {}→{}", f.name, f.expect_value, f.actual_value))
                    .collect();
                let detail = if changed_names.is_empty() {
                    format!(
                        "预期 {} vs 实测 {}（{} 位差异，掩码 {}）",
                        res.expect_hex, res.actual_hex, res.changed_bit_count, res.diff_hex
                    )
                } else {
                    format!(
                        "{} 存在 {} 位实测差异：{}",
                        res.query,
                        res.changed_bit_count,
                        changed_names.join("，")
                    )
                };
                findings.push(RegProofreadFinding {
                    line: start_line,
                    severity: "info".to_string(),
                    title: format!("寄存器预期与实测存在差异：{}", res.query),
                    detail,
                });
            }
        }
    }

    findings
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::svd::{parse_svd_xml, LoadedSvdChip};

    #[test]
    fn decodes_reg_manual_and_svd_and_regdiff() {
        let xml = r#"<device schemaVersion="1.1"><name>STM32F407</name><peripherals>
          <peripheral><name>USART1</name><baseAddress>0x40011000</baseAddress><registers>
            <register><name>CR1</name><addressOffset>0x0C</addressOffset><size>32</size><resetValue>0</resetValue>
              <fields>
                <field><name>UE</name><description>USART enable</description><bitOffset>13</bitOffset><bitWidth>1</bitWidth></field>
                <field><name>TE</name><description>Transmitter enable</description><bitOffset>3</bitOffset><bitWidth>1</bitWidth></field>
                <field><name>RE</name><description>Receiver enable</description><bitOffset>2</bitOffset><bitWidth>1</bitWidth></field>
              </fields>
            </register>
          </registers></peripheral></peripherals></device>"#;
        let idx = parse_svd_xml(xml).unwrap();
        let mut reg = SvdRegistry::default();
        reg.upsert_chip(
            LoadedSvdChip::from_index("t1".into(), "t1.svd".into(), "t1.svd".into(), idx),
            true,
        );

        let res = decode_reg_block("# svd: auto\nUSART1->CR1 = (1 << 13) | 0x0C\n", &reg);
        assert_eq!(res.entries.len(), 1);
        assert!(res.entries[0].from_svd);
        assert_eq!(res.entries[0].value, 0x200C);
        assert_eq!(res.entries[0].fields[0].name, "UE");
        assert_eq!(res.entries[0].fields[0].value, 1);

        let diff = decode_reg_diff_block(
            "# svd: auto\nUSART1->CR1\nexpect: 0x0000200C\nactual: 0x0000000C\n",
            &reg,
        );
        assert_eq!(diff.changed_bit_count, 1);
        assert_eq!(diff.diff_mask, 1 << 13);
        assert!(diff.fields.iter().any(|f| f.name == "UE" && f.changed));

        // Manual fallback without SVD
        let empty = SvdRegistry::default();
        let manual = decode_reg_block(
            "CUSTOM_CTRL = 0x2008\n[13] EN: Enable\n[3] TX: TX Enable\n",
            &empty,
        );
        assert!(!manual.entries[0].from_svd);
        assert_eq!(manual.entries[0].fields.len(), 2);
        assert_eq!(manual.entries[0].fields[0].value, 1);
    }
}
