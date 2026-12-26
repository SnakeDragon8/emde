use super::asm_ld::{eval_asm_constant_info, eval_linker_symbol_info, is_asm_path, is_linker_path};
use super::ast_scope::is_builtin_c_type;
use super::{
    cached_file_index, extract_declarator_ident, extract_hidden_pointer_typedefs_from_str,
    node_text, PeekFieldRow, SymbolLocation, SymbolOrigin, SymbolPeekInfo,
};
use crate::cache::{get_or_load_file, scan_project_files};
use crate::layout::{compute_struct_layouts, AbiSpec, StructLayout};
use crate::macros::{MacroEvalResult, MacroLookup};
use crate::{with_parser, SupportedLang};
use std::fs;
use std::path::Path;
use tree_sitter::Node;

fn collapse_spaces(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn strip_decl_initializer(sig: &str) -> String {
    let mut s = sig.trim();
    if let Some(idx) = s.find("//") {
        s = &s[..idx];
    }
    if let Some(idx) = s.find("/*") {
        s = &s[..idx];
    }
    if let Some(idx) = s.find('=') {
        s = &s[..idx];
    }
    collapse_spaces(s.trim().trim_end_matches(';').trim_end_matches(',').trim())
}

/// Extract the exact matching parameter declaration when `sig` is a full function header
/// (e.g. `void FOC_StepCurrentLoop(MotorState_t *motor, const FocMotorConfig_t *cfg) {`).
fn extract_param_decl(sig: &str, param_name: &str) -> Option<String> {
    let open = sig.find('(')?;
    let close = sig.rfind(')')?;
    if close <= open {
        return None;
    }
    let inside = &sig[open + 1..close];
    for part in inside.split(',') {
        let cleaned = collapse_spaces(part.trim());
        let has_word = cleaned
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|tok| tok == param_name);
        if has_word {
            return Some(cleaned);
        }
    }
    None
}

pub(super) struct ParsedClangdHover {
    pub(super) kind: String,
    pub(super) signature: String,
    pub(super) owner: Option<String>,
    pub(super) aka_type: Option<String>,
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head.trim_end())
    } else {
        head
    }
}

fn strip_comments_only(sig: &str) -> String {
    let mut s = sig.trim();
    if let Some(idx) = s.find("//") {
        s = &s[..idx];
    }
    if let Some(idx) = s.find("/*") {
        s = &s[..idx];
    }
    collapse_spaces(s.trim().trim_end_matches(';').trim_end_matches(',').trim())
}

/// Format a C declaration while preserving its full initializer (`= ...`),
/// only clamping absurdly large multi-line table initializers (> 240 chars).
fn format_decl_preserving_init(raw: &str) -> String {
    let cleaned = strip_comments_only(raw);
    if let Some((lhs, rhs)) = cleaned.split_once('=') {
        let lhs_t = lhs.trim();
        let rhs_t = rhs.trim();
        if rhs_t.is_empty() {
            lhs_t.to_string()
        } else {
            let rhs_full = truncate_chars(rhs_t, 240);
            format!("{lhs_t} = {rhs_full}")
        }
    } else {
        cleaned
    }
}

pub(super) fn is_section_banner_comment(s: &str) -> bool {
    // Reject decorative section dividers such as `/* === 磁编码器与 CAN1 通信 === */` or `// --- Config ---`
    s.contains("===")
        || s.contains("---")
        || s.contains("***")
        || s.contains("###")
        || s.contains("~~~")
        || s.contains("___")
        || s.contains("───")
        || s.contains("━━━")
        || s.contains("═══")
}

pub(super) fn clean_comment_line(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    for prefix in [
        "///<", "//!<", "///", "//!", "//", "/**<", "/*!<", "/**", "/*!", "/*", ";;", ";", "@",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
            break;
        }
    }
    if let Some(rest) = s.strip_suffix("*/") {
        s = rest.trim();
    }
    s = s.trim_start_matches('*').trim();
    for tag in ["@brief", "\\brief", "@details", "\\details"] {
        if let Some(rest) = s.strip_prefix(tag) {
            s = rest.trim();
        }
    }
    if s.is_empty()
        || s.starts_with('@')
        || s.starts_with('\\')
        || is_section_banner_comment(s)
        || s.chars().all(|c| matches!(c, '=' | '-' | '*' | '/' | '#' | '_' | ' '))
    {
        return None;
    }
    let collapsed = collapse_spaces(s);
    if collapsed.is_empty() {
        None
    } else {
        Some(truncate_chars(&collapsed, 240))
    }
}

/// Extract a concise single-line doc/unit comment directly on or immediately above `decl_line_1based`.
pub(super) fn extract_decl_doc_comment(source: &str, decl_line_1based: usize) -> Option<String> {
    extract_decl_doc_comment_with_style(source, decl_line_1based, false, false)
}

fn extract_decl_doc_comment_with_style(
    source: &str,
    decl_line_1based: usize,
    allow_semicolon_comment: bool,
    allow_at_comment: bool,
) -> Option<String> {
    if decl_line_1based == 0 {
        return None;
    }
    let lines: Vec<&str> = source.lines().collect();
    let idx = decl_line_1based - 1;
    if idx >= lines.len() {
        return None;
    }

    // 1. Trailing inline comment on the declaration line itself (e.g. `uint16_t vbus_mv; /* 母线电压 (mV) */`)
    let cur_line = lines[idx];
    let bytes = cur_line.as_bytes();
    let mut in_str: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_str {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == q {
                in_str = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            in_str = Some(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && (bytes[i + 1] == b'/' || bytes[i + 1] == b'*') {
            if let Some(doc) = clean_comment_line(&cur_line[i..]) {
                return Some(doc);
            }
            break;
        }
        if (allow_semicolon_comment && b == b';') || (allow_at_comment && b == b'@') {
            if let Some(doc) = clean_comment_line(&cur_line[i..]) {
                return Some(doc);
            }
            break;
        }
        i += 1;
    }

    // 2. Immediately preceding comment line / block comment ending on `decl_line_1based - 1`
    if idx == 0 {
        return None;
    }
    let prev = lines[idx - 1].trim();
    // If this line starts a tightly-packed `#define` cluster (next line is also `#define`),
    // a plain `/* ... */` or `// ...` comment above it is a group heading for all macros, NOT just the first one.
    let is_macro_cluster_head = cur_line.trim_start().starts_with("#define")
        && lines
            .get(idx + 1)
            .is_some_and(|next| next.trim_start().starts_with("#define"));
    let is_explicit_doc_comment = prev.starts_with("///")
        || prev.starts_with("//!")
        || prev.starts_with("/**")
        || prev.starts_with("/*!");
    if is_macro_cluster_head && !is_explicit_doc_comment {
        return None;
    }
    if prev.starts_with("//")
        || (allow_semicolon_comment && prev.starts_with(';'))
        || (allow_at_comment && prev.starts_with('@'))
    {
        // Walk up contiguous single-line comments to grab the first meaningful line (often `@brief` or summary)
        let line_prefix = if prev.starts_with("//") {
            "//"
        } else if prev.starts_with(';') {
            ";"
        } else {
            "@"
        };
        let mut start = idx - 1;
        while start > 0 && lines[start - 1].trim().starts_with(line_prefix) && (idx - start) < 6 {
            start -= 1;
        }
        for line in &lines[start..idx] {
            if let Some(doc) = clean_comment_line(line) {
                return Some(doc);
            }
        }
    } else if prev.ends_with("*/") {
        if prev.starts_with("/*") {
            return clean_comment_line(prev);
        }
        let mut start = idx - 1;
        while start > 0 && !lines[start].contains("/*") && (idx - start) < 8 {
            start -= 1;
        }
        for line in &lines[start..idx] {
            if let Some(doc) = clean_comment_line(line) {
                return Some(doc);
            }
        }
    }
    None
}

#[derive(Debug, Default)]
struct VarDeclAstDetails {
    enclosing_fn: Option<String>,
    is_param: bool,
    is_global: bool,
    is_static_or_extern: bool,
    has_initializer: bool,
    full_decl: Option<String>,
    decl_line: Option<usize>,
}

fn extract_fn_name_from_def(fn_node: Node, source: &[u8]) -> Option<String> {
    let decl = fn_node.child_by_field_name("declarator")?;
    extract_declarator_ident(decl, source).map(|s| s.to_string())
}

fn decl_has_storage_class(decl_node: Node, source: &[u8]) -> bool {
    let mut cur = decl_node.walk();
    for ch in decl_node.children(&mut cur) {
        if ch.kind() == "storage_class_specifier" {
            let txt = node_text(ch, source).trim();
            if matches!(txt, "static" | "extern") {
                return true;
            }
        }
    }
    false
}

fn decl_has_initializer_for(decl_node: Node, source: &[u8], target_name: &str) -> bool {
    let mut cur = decl_node.walk();
    for ch in decl_node.children(&mut cur) {
        if ch.kind() == "init_declarator" && extract_declarator_ident(ch, source) == Some(target_name) {
            return true;
        }
    }
    false
}

/// Inspect exact AST declaration metadata at `decl_line_1based` (enclosing function, global/local/param,
/// initializer presence & full declaration text with initializer preserved).
fn inspect_var_decl_ast(source: &str, symbol_name: &str, decl_line_1based: usize) -> VarDeclAstDetails {
    let mut out = VarDeclAstDetails::default();
    if decl_line_1based == 0 {
        return out;
    }
    let Some(tree) = with_parser(SupportedLang::C, |parser| parser.parse(source, None)).flatten() else {
        return out;
    };
    let bytes = source.as_bytes();
    let target_row = decl_line_1based - 1;
    let line_text = source.lines().nth(target_row).unwrap_or("");
    let col_idx = line_text.find(symbol_name).unwrap_or(0);
    let pt = tree_sitter::Point { row: target_row, column: col_idx };
    let Some(mut cur) = tree.root_node().descendant_for_point_range(pt, pt) else {
        return out;
    };

    loop {
        match cur.kind() {
            "parameter_declaration" => {
                out.is_param = true;
                out.decl_line = Some(cur.start_position().row + 1);
                out.full_decl = Some(strip_decl_initializer(node_text(cur, bytes)));
                let mut anc = cur.parent();
                while let Some(a) = anc {
                    if a.kind() == "function_definition" {
                        out.enclosing_fn = extract_fn_name_from_def(a, bytes);
                        break;
                    }
                    anc = a.parent();
                }
                return out;
            }
            "declaration" => {
                let is_top = cur.parent().is_some_and(|p| {
                    matches!(p.kind(), "translation_unit" | "preproc_if" | "preproc_ifdef" | "preproc_else")
                });
                out.is_global = is_top;
                out.is_static_or_extern = decl_has_storage_class(cur, bytes);
                out.has_initializer = decl_has_initializer_for(cur, bytes, symbol_name);
                out.decl_line = Some(cur.start_position().row + 1);
                out.full_decl = Some(format_decl_preserving_init(node_text(cur, bytes)));
                if !is_top {
                    let mut anc = cur.parent();
                    while let Some(a) = anc {
                        if a.kind() == "function_definition" {
                            out.enclosing_fn = extract_fn_name_from_def(a, bytes);
                            break;
                        }
                        anc = a.parent();
                    }
                }
                return out;
            }
            _ => {}
        }
        let Some(p) = cur.parent() else { break };
        cur = p;
    }
    out
}

fn extract_enclosing_enum_name(source: &str, decl_line_1based: usize) -> Option<String> {
    if decl_line_1based == 0 {
        return None;
    }
    let tree = with_parser(SupportedLang::C, |parser| parser.parse(source, None)).flatten()?;
    let bytes = source.as_bytes();
    let pt = tree_sitter::Point {
        row: decl_line_1based - 1,
        column: source
            .lines()
            .nth(decl_line_1based - 1)
            .map(|l| l.len() - l.trim_start().len())
            .unwrap_or(0),
    };
    let mut cur = tree.root_node().descendant_for_point_range(pt, pt)?;
    loop {
        if cur.kind() == "enum_specifier" {
            if let Some(p) = cur.parent() {
                if p.kind() == "type_definition" {
                    if let Some(d) = p.child_by_field_name("declarator") {
                        if let Some(id) = extract_declarator_ident(d, bytes) {
                            return Some(id.to_string());
                        }
                    }
                }
            }
            if let Some(n) = cur.child_by_field_name("name") {
                let txt = node_text(n, bytes).trim();
                if !txt.is_empty() {
                    return Some(txt.to_string());
                }
            }
            return None;
        }
        cur = cur.parent()?;
    }
}

fn is_obvious_fixed_scalar(
    type_name: &str,
    is_pointer: bool,
    array_len: Option<usize>,
    bit_width: Option<usize>,
) -> bool {
    if is_pointer || array_len.is_some() || bit_width.is_some() {
        return false;
    }
    let norm = crate::layout::strip_c_type_qualifiers(type_name);
    matches!(
        norm.as_str(),
        "bool"
            | "_Bool"
            | "char"
            | "signed char"
            | "unsigned char"
            | "int8_t"
            | "uint8_t"
            | "u8"
            | "i8"
            | "short"
            | "unsigned short"
            | "int16_t"
            | "uint16_t"
            | "u16"
            | "i16"
            | "int"
            | "unsigned"
            | "unsigned int"
            | "int32_t"
            | "uint32_t"
            | "u32"
            | "i32"
            | "float"
            | "int64_t"
            | "uint64_t"
            | "u64"
            | "i64"
            | "double"
    )
}

fn abi_non_default_tag(abi: &AbiSpec) -> Option<String> {
    if let Some(p) = abi.pack {
        Some(format!("pack({p})"))
    } else if abi.pointer_bits >= 64 {
        Some("64b".to_string())
    } else {
        None
    }
}

fn format_hex_compact(val: i64) -> String {
    if val >= 0 {
        let u = val as u64;
        if u <= 0xFF {
            format!("0x{u:02X}")
        } else {
            format!("0x{u:X}")
        }
    } else {
        format!("-0x{:X}", val.unsigned_abs())
    }
}

fn strip_c_int_suffix(s: &str) -> &str {
    s.trim()
        .trim_start_matches('(')
        .trim_end_matches(')')
        .trim()
        .trim_end_matches(['u', 'U', 'l', 'L'])
}

/// Embedded-first bitmask / numeric meta formatter:
/// - Single-bit shift/hex masks (`(1U << 13)`, `0x2000U`) -> `bit[13] · 0x2000`
/// - Contiguous multi-bit masks (`0x3FFFU`, `0x3U << 6`) -> `bits[13:0] · 0x3FFF` / `bits[7:6] · 0xC0`
/// - Pure decimal literals (`24000U`) -> `0x5DC0` only (omitted for small `< 16` literals — zero repetition!)
/// - Expression macros (`(24U * 1000U)`) -> `24000 · 0x5DC0`
/// - Enum constants -> `= 1` / `= 2` (or bitmask / `= 24000 · 0x5DC0` for larger/mask enums)
fn format_macro_or_enum_meta(
    raw_body: &str,
    expanded: &str,
    numeric_value: Option<i64>,
    is_enum: bool,
) -> Option<String> {
    let Some(val) = numeric_value else {
        if !expanded.is_empty() && expanded != raw_body {
            return Some(truncate_chars(expanded, 160));
        }
        return None;
    };

    let hex = format_hex_compact(val);
    let looks_bitmask_expr = raw_body.contains("<<")
        || expanded.contains("<<")
        || raw_body.contains("0x")
        || raw_body.contains("0X")
        || raw_body.contains("0b")
        || raw_body.contains("0B")
        || raw_body.contains('|');

    if val > 0 && looks_bitmask_expr {
        let u = val as u64;
        let lo = u.trailing_zeros();
        let shifted = u >> lo;
        if shifted == 1 {
            return Some(format!("bit[{lo}] · {hex}"));
        }
        if (shifted & (shifted + 1)) == 0 {
            let hi = 63 - u.leading_zeros();
            if hi > lo {
                return Some(format!("bits[{hi}:{lo}] · {hex}"));
            }
        }
        return Some(format!("{hex} · {val}"));
    }

    if is_enum {
        if val.unsigned_abs() >= 16 {
            return Some(format!("= {val} · {hex}"));
        }
        return Some(format!("= {val}"));
    }

    // Pure numeric literal macro (e.g. `#define VBUS_LIMIT_MV 24000U` or `#define POLE_PAIRS 7U`)
    let stripped_body = strip_c_int_suffix(raw_body);
    if stripped_body == val.to_string() {
        if val.unsigned_abs() >= 16 {
            return Some(hex);
        }
        return None;
    }

    if val.unsigned_abs() >= 16 {
        Some(format!("{val} · {hex}"))
    } else {
        Some(val.to_string())
    }
}

/// Borrow a contiguous UTF-8 subslice covering 1-based inclusive
/// `[target_line - before_lines ..= target_line + after_lines]` with ZERO heap allocation,
/// returning `(slice, rel_target_line_1based)`.
fn borrow_line_window(
    source: &str,
    target_line_1based: usize,
    before_lines: usize,
    after_lines: usize,
) -> (&str, usize) {
    if source.is_empty() || target_line_1based == 0 {
        return (source, target_line_1based);
    }
    let from_line = target_line_1based.saturating_sub(before_lines).max(1);
    let to_line = target_line_1based.saturating_add(after_lines);
    let bytes = source.as_bytes();
    let mut cur_line = 1usize;
    let mut start_byte = 0usize;
    let mut end_byte = source.len();
    let mut found_start = from_line == 1;

    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            if cur_line == to_line {
                end_byte = i + 1;
                break;
            }
            cur_line += 1;
            if !found_start && cur_line == from_line {
                start_byte = i + 1;
                found_start = true;
            }
        }
    }
    if !found_start {
        return ("", 0);
    }
    (&source[start_byte..end_byte], target_line_1based - from_line + 1)
}

/// Extract an underlying pointer / function-pointer type hidden behind a typedef (e.g. `MotorHandle_t` -> `MotorState_t *`).
#[allow(clippy::too_many_arguments)]
fn resolve_hidden_typedef_sub_type(
    clangd_aka: Option<&str>,
    from_clangd: bool,
    signature: &str,
    symbol_name: &str,
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    current_code: Option<&str>,
    peer_code: Option<&str>,
) -> Option<String> {
    // If the signature itself already visibly contains `*`, pointer indirection is NOT hidden!
    if signature.contains('*') {
        return None;
    }
    if let Some(aka) = clangd_aka {
        let clean = collapse_spaces(aka.trim());
        if clean.contains('*') {
            return Some(clean);
        }
        // Compiler-verified canonical type does not contain `*` — never scan the workspace!
        if from_clangd {
            return None;
        }
    }
    // Tree-sitter AST fallback: check if custom type is `typedef ... *CustomType_t;`
    let ty = extract_custom_type_from_decl(signature, symbol_name)?;
    for snippet in [current_code, peer_code].into_iter().flatten() {
        if snippet.contains("typedef") && snippet.contains('*') && snippet.contains(&ty) {
            if let Some(hit) = extract_hidden_pointer_typedefs_from_str(snippet).remove(&ty) {
                return Some(hit);
            }
        }
    }
    let search_root = project_root.or(workspace_root)?;
    let scanned = scan_project_files(search_root);
    let is_header = |cf: &crate::cache::CachedFile| {
        cf.path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| {
                ext.eq_ignore_ascii_case("h")
                    || ext.eq_ignore_ascii_case("hpp")
                    || ext.eq_ignore_ascii_case("hh")
                    || ext.eq_ignore_ascii_case("hxx")
            })
    };

    let mut pass1_headers = Vec::new();
    let mut pass1_sources = Vec::new();
    for cf in scanned.files.iter() {
        if !cf.has_typedef {
            continue;
        }
        if cf.ast_index.get().is_some() {
            if let Some(hit) = cached_file_index(cf).hidden_typedefs.get(&ty) {
                return Some(hit.clone());
            }
            continue;
        }
        if !cf.content.contains('*') || !cf.content.contains(&ty) {
            continue;
        }
        if super::file_likely_defines_symbol(&cf.content, &ty) {
            if is_header(cf) {
                pass1_headers.push(cf);
            } else {
                pass1_sources.push(cf);
            }
        }
    }
    for cf in pass1_headers.into_iter().chain(pass1_sources) {
        if let Some(hit) = cached_file_index(cf).hidden_typedefs.get(&ty) {
            return Some(hit.clone());
        }
    }
    None
}

/// Parse clangd's native LSP `textDocument/hover` markdown payload directly (standard VS Code / Zed
/// format: `### param \`motor\`` + `Type: ...` + fenced code block `// In FOC_StepCurrentLoop\nMotorState_t *motor`).
/// Note: NEVER scrape prose/doc_comment from clangd's generated markdown (which injects boilerplate like
/// `Parameters:`, `- \`MotorState_t * motor\``, `Passed as motor`, etc.); real comments ONLY come from
/// the actual source file via `extract_decl_doc_comment`.
pub(crate) fn parse_clangd_hover_kind(hover_text: &str) -> Option<String> {
    parse_clangd_hover(hover_text).map(|p| p.kind)
}

pub(super) fn parse_clangd_hover(hover_text: &str) -> Option<ParsedClangdHover> {
    let mut header_kind: Option<String> = None;
    let mut owner: Option<String> = None;
    let mut aka_type: Option<String> = None;
    let mut code_lines: Vec<String> = Vec::new();
    let mut in_fence = false;

    for raw in hover_text.lines() {
        let t = raw.trim();
        if t.starts_with("### ") && header_kind.is_none() {
            let first_word = t.trim_start_matches("### ").split_whitespace().next().unwrap_or("");
            header_kind = Some(
                match first_word {
                    "param" | "parameter" => "param",
                    "variable" | "local" | "global-variable" => "variable",
                    "field" | "member" => "field",
                    "function" | "method" => "fn",
                    "macro" => "macro",
                    "enum-constant" | "enumerator" => "enum",
                    "struct" | "class" => "struct",
                    "union" => "union",
                    "enum" => "enum",
                    "type-alias" | "typedef" => "typedef",
                    _ => first_word,
                }
                .to_string(),
            );
            continue;
        }
        if t.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            if let Some(rest) = t.strip_prefix("// In ") {
                let o = rest.trim();
                if !o.is_empty() && !o.starts_with('(') {
                    owner = Some(o.to_string());
                }
            } else if !t.is_empty() && !t.starts_with("//") {
                let cleaned = t
                    .strip_prefix("public:")
                    .or_else(|| t.strip_prefix("private:"))
                    .or_else(|| t.strip_prefix("protected:"))
                    .unwrap_or(t)
                    .trim();
                if !cleaned.is_empty() {
                    code_lines.push(cleaned.to_string());
                }
            }
        } else if t.starts_with("Type:") {
            if let Some(aka_pos) = t.find("(aka `") {
                let rest = &t[aka_pos + 6..];
                if let Some(end) = rest.find('`') {
                    let aka = rest[..end].trim();
                    if !aka.is_empty() {
                        aka_type = Some(aka.to_string());
                    }
                }
            }
        }
    }

    let raw_kind = header_kind?;
    let kind = if raw_kind == "variable" {
        if owner.is_some() {
            "local".to_string()
        } else {
            "global".to_string()
        }
    } else {
        raw_kind
    };

    let joined = collapse_spaces(&code_lines.join(" "));
    let sig = if kind == "fn" {
        collapse_spaces(joined.trim_end_matches('{').trim())
    } else if kind == "local" || kind == "global" {
        format_decl_preserving_init(&joined)
    } else {
        strip_decl_initializer(&joined)
    };
    if sig.is_empty() {
        return None;
    }
    Some(ParsedClangdHover {
        kind,
        signature: sig,
        owner,
        aka_type,
    })
}

fn extract_custom_type_from_decl(decl: &str, var_name: &str) -> Option<String> {
    let before = decl.rsplit_once(var_name).map(|(l, _)| l).unwrap_or(decl);
    for tok in before.split(|c: char| !c.is_ascii_alphanumeric() && c != '_') {
        if tok.is_empty() {
            continue;
        }
        if matches!(
            tok,
            "const" | "volatile" | "static" | "extern" | "register" | "struct" | "union" | "enum" | "unsigned" | "signed" | "__IO" | "__I" | "__O"
        ) || is_builtin_c_type(tok)
        {
            continue;
        }
        return Some(tok.to_string());
    }
    None
}

fn format_struct_meta(st: &StructLayout, abi: &AbiSpec) -> String {
    let mut parts: Vec<String> = vec![format!("{} B", st.total_size)];
    if st.padding_bytes > 0 {
        parts.push(format!("{} B pad", st.padding_bytes));
    } else if st.packed_detected && abi.pack.is_none() {
        parts.push("packed".to_string());
    }
    if let Some(abi_tag) = abi_non_default_tag(abi) {
        parts.push(abi_tag);
    }
    parts.join(" · ")
}

fn build_struct_field_preview(st: &StructLayout) -> (Option<Vec<PeekFieldRow>>, Option<usize>) {
    const MAX_PREVIEW_ROWS: usize = 8;
    if st.fields.is_empty() {
        return (None, None);
    }
    let to_row = |f: &crate::layout::StructFieldLayout| -> PeekFieldRow {
        let mut offset = format!("+0x{:02X}", f.offset);
        if let (Some(bw), Some(bo)) = (f.bit_width, f.bit_offset) {
            if bw <= 1 {
                offset.push_str(&format!(" [{bo}]"));
            } else {
                offset.push_str(&format!(" [{}:{}]", bo + bw - 1, bo));
            }
        }
        if f.is_padding {
            PeekFieldRow {
                offset,
                type_name: "pad".to_string(),
                name: format!("{} B", f.size),
                is_padding: true,
            }
        } else {
            let name = if let Some(len) = f.array_len {
                format!("{}[{len}]", f.name)
            } else if let Some(bw) = f.bit_width {
                format!("{} : {bw}", f.name)
            } else {
                f.name.clone()
            };
            PeekFieldRow {
                offset,
                type_name: f.type_name.clone(),
                name,
                is_padding: false,
            }
        }
    };

    if st.fields.len() <= MAX_PREVIEW_ROWS {
        return (Some(st.fields.iter().map(to_row).collect()), None);
    }

    let omitted_real = st.fields[MAX_PREVIEW_ROWS..]
        .iter()
        .filter(|f| !f.is_padding)
        .count();
    if omitted_real == 0 {
        return (Some(st.fields.iter().map(to_row).collect()), None);
    }
    let rows = st.fields[..MAX_PREVIEW_ROWS].iter().map(to_row).collect();
    (Some(rows), Some(omitted_real))
}

fn format_field_meta(f: &crate::layout::StructFieldLayout, abi: &AbiSpec) -> String {
    let mut head = format!("+0x{:02X}", f.offset);
    if let (Some(bw), Some(bo)) = (f.bit_width, f.bit_offset) {
        if bw <= 1 {
            head.push_str(&format!(" [{bo}]"));
        } else {
            head.push_str(&format!(" [{}:{}]", bo + bw - 1, bo));
        }
    }
    let mut parts: Vec<String> = vec![head];
    let is_ptr = f.type_name.contains('*');
    if f.bit_width.is_none()
        && !is_obvious_fixed_scalar(&f.type_name, is_ptr, f.array_len, f.bit_width)
    {
        parts.push(format!("{} B", f.size));
    }
    if let Some(abi_tag) = abi_non_default_tag(abi) {
        parts.push(abi_tag);
    }
    parts.join(" · ")
}

fn compute_single_struct_layout<L: MacroLookup + ?Sized>(
    source: &str,
    struct_name: &str,
    span_lines: Option<(usize, usize)>,
    abi: &AbiSpec,
    defines: &L,
) -> Option<StructLayout> {
    // For huge CMSIS device headers (>32 KiB without `#pragma pack`), slice the exact struct
    // range first so hovering `TIM_TypeDef` lays out 1 struct instead of 60 peripheral structs.
    if source.len() > 32_768 && !source.contains("pragma") {
        if let Some((s, e)) = span_lines {
            let (slice, _) = borrow_line_window(source, s, 2, e.saturating_sub(s) + 4);
            if let Some(hit) = compute_struct_layouts(slice, abi, defines)
                .into_iter()
                .find(|st| st.name == struct_name)
            {
                let has_unresolved_custom = hit.fields.iter().any(|f| {
                    if f.is_padding || f.type_name.contains('*') {
                        return false;
                    }
                    let clean = crate::layout::strip_c_type_qualifiers(&f.type_name);
                    !clean.is_empty() && !is_builtin_c_type(&clean)
                });
                if !has_unresolved_custom {
                    return Some(hit);
                }
            }
        }
    }
    compute_struct_layouts(source, abi, defines)
        .into_iter()
        .find(|s| s.name == struct_name)
}

fn find_struct_layout_in_project<L: MacroLookup + ?Sized>(
    struct_name: &str,
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    abi: &AbiSpec,
    defines: &L,
    extra_code: Option<&str>,
    peer_code: Option<&str>,
) -> Option<StructLayout> {
    for snippet in [extra_code, peer_code].into_iter().flatten() {
        if snippet.contains(struct_name) && (snippet.contains("struct") || snippet.contains("union")) {
            if let Some(hit) = compute_struct_layouts(snippet, abi, defines)
                .into_iter()
                .find(|s| s.name == struct_name)
            {
                return Some(hit);
            }
        }
    }
    let search_root = project_root.or(workspace_root)?;
    let scanned = scan_project_files(search_root);
    let is_header = |cf: &crate::cache::CachedFile| {
        cf.path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| {
                ext.eq_ignore_ascii_case("h")
                    || ext.eq_ignore_ascii_case("hpp")
                    || ext.eq_ignore_ascii_case("hh")
                    || ext.eq_ignore_ascii_case("hxx")
            })
    };
    let mut pass1_headers = Vec::new();
    let mut pass1_sources = Vec::new();
    let mut pass2 = Vec::new();
    for cf in scanned.files.iter() {
        if !cf.has_struct_or_union {
            continue;
        }
        if cf.ast_index.get().is_some() {
            if let Some(sym) = cached_file_index(cf).all_def_symbols.get(struct_name) {
                if matches!(sym.kind, "struct" | "union") {
                    if let Some(hit) = compute_single_struct_layout(
                        &cf.content,
                        struct_name,
                        Some((sym.start_line, sym.end_line)),
                        abi,
                        defines,
                    ) {
                        return Some(hit);
                    }
                }
            }
            continue;
        }
        if !cf.content.contains(struct_name) {
            continue;
        }
        if super::file_likely_defines_symbol(&cf.content, struct_name) {
            if is_header(cf) {
                pass1_headers.push(cf);
            } else {
                pass1_sources.push(cf);
            }
        } else {
            pass2.push(cf);
        }
    }
    for cf in pass1_headers
        .into_iter()
        .chain(pass1_sources)
        .chain(pass2)
    {
        let idx = cached_file_index(cf);
        let Some(sym) = idx.all_def_symbols.get(struct_name) else {
            continue;
        };
        if !matches!(sym.kind, "struct" | "union") {
            continue;
        }
        if let Some(hit) = compute_single_struct_layout(
            &cf.content,
            struct_name,
            Some((sym.start_line, sym.end_line)),
            abi,
            defines,
        ) {
            return Some(hit);
        }
    }
    None
}

/// Build concise, embedded-first Ctrl+Hover peek metadata (micro-dot pure-code card):
/// - Prioritizes native `clangd` LSP `textDocument/hover`, enriched with AST initializer/uninit detection,
///   active-ABI struct sizes & field/bitfield offsets, bitmask `bit[N]` / `bits[M:N]` macro analysis,
///   typedef-hidden pointer desugaring, and single-line declaration doc/unit comments.
/// - Strictly layered by symbol intent: NEVER attaches struct size/padding to variable pointers, and
///   NEVER repeats obvious fixed-width scalar sizes (`uint16_t` -> no `2 B`, `uint32_t` -> no `4 B`).
#[allow(clippy::too_many_arguments)]
pub fn build_symbol_peek_info<L: MacroLookup + ?Sized>(
    symbol_name: &str,
    definition: Option<&SymbolLocation>,
    macro_eval: Option<&MacroEvalResult>,
    hover_text: Option<&str>,
    abi: &AbiSpec,
    defines: &L,
    workspace_root: &Path,
    project_root: Option<&Path>,
    current_code: Option<&str>,
) -> Option<SymbolPeekInfo> {
    build_symbol_peek_info_in_scope(
        symbol_name,
        definition,
        macro_eval,
        hover_text,
        abi,
        defines,
        Some(workspace_root),
        project_root,
        current_code,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_symbol_peek_info_in_scope<L: MacroLookup + ?Sized>(
    symbol_name: &str,
    definition: Option<&SymbolLocation>,
    macro_eval: Option<&MacroEvalResult>,
    hover_text: Option<&str>,
    abi: &AbiSpec,
    defines: &L,
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    current_code: Option<&str>,
    peer_code: Option<&str>,
) -> Option<SymbolPeekInfo> {
    build_symbol_peek_info_with_source(
        symbol_name,
        definition,
        None,
        macro_eval,
        hover_text,
        abi,
        defines,
        workspace_root,
        project_root,
        current_code,
        peer_code,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_symbol_peek_info_with_source<L: MacroLookup + ?Sized>(
    symbol_name: &str,
    definition: Option<&SymbolLocation>,
    def_source_override: Option<&str>,
    macro_eval: Option<&MacroEvalResult>,
    hover_text: Option<&str>,
    abi: &AbiSpec,
    defines: &L,
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    current_code: Option<&str>,
    peer_code: Option<&str>,
) -> Option<SymbolPeekInfo> {
    let cached_def_file: Option<std::sync::Arc<crate::cache::CachedFile>>;
    let owned_def_text: Option<String>;

    let (def_text, def_rel_line, def_rel_end_line): (Option<&str>, Option<usize>, Option<usize>) =
        match definition {
            Some(def) if !def.context_lines.is_empty() => {
                let base = def.context_lines.first().map(|l| l.line_no).unwrap_or(1);
                let txt = def
                    .context_lines
                    .iter()
                    .map(|l| l.text.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                owned_def_text = Some(txt);
                let rel_start = def.start_line.saturating_sub(base) + 1;
                let rel_end = def.end_line.saturating_sub(base) + 1;
                (owned_def_text.as_deref(), Some(rel_start), Some(rel_end))
            }
            Some(def) if def_source_override.is_some() => {
                (def_source_override, Some(def.start_line), Some(def.end_line))
            }
            Some(def) if def.origin.is_real_file() => {
                cached_def_file = get_or_load_file(Path::new(&def.file_path));
                if let Some(ref cf) = cached_def_file {
                    (Some(cf.content.as_str()), Some(def.start_line), Some(def.end_line))
                } else {
                    owned_def_text = fs::read_to_string(&def.file_path).ok();
                    (owned_def_text.as_deref(), Some(def.start_line), Some(def.end_line))
                }
            }
            Some(def) if matches!(def.origin, SymbolOrigin::CurrentSnippet) => {
                (current_code, Some(def.start_line), Some(def.end_line))
            }
            Some(def) if matches!(def.origin, SymbolOrigin::CurrentDocument) => {
                (peer_code, Some(def.start_line), Some(def.end_line))
            }
            Some(_) | None => (None, None, None),
        };

    let def_is_asm = definition.is_some_and(|d| {
        is_asm_path(Path::new(&d.rel_path))
            || d.language.as_deref().is_some_and(super::is_asm_lang)
            || d.kind == "label"
    });
    let def_is_ld = definition.is_some_and(|d| {
        is_linker_path(Path::new(&d.rel_path))
            || d.language.as_deref().is_some_and(super::is_linker_lang)
    });
    let def_is_sct = definition.is_some_and(|d| {
        Path::new(&d.rel_path)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("sct"))
    });
    let def_doc_comment = def_text
        .zip(def_rel_line)
        .and_then(|(txt, ln)| {
            let (win, rel_ln) = borrow_line_window(txt, ln, 24, 2);
            extract_decl_doc_comment_with_style(win, rel_ln, def_is_asm || def_is_sct, def_is_asm)
        });
    let def_file_short = definition.and_then(|d| d.origin.peek_scope_label());

    // 1. Macro or C enum constant
    if let Some(me) = macro_eval {
        let is_enum = definition.is_some_and(|d| d.kind == "enum_value");
        let kind = if is_enum { "enum" } else { "macro" }.to_string();
        let meta_right = format_macro_or_enum_meta(&me.raw_body, &me.expanded, me.numeric_value, is_enum);
        let meta_tone = meta_right.as_ref().map(|_| "accent".to_string());

        let scope_label = if is_enum {
            let enum_name = def_text
                .zip(def_rel_line)
                .and_then(|(txt, ln)| {
                    let (win, rel_ln) = borrow_line_window(txt, ln, 250, 120);
                    extract_enclosing_enum_name(win, rel_ln)
                });
            Some(match enum_name {
                Some(en) => format!("enum {en}"),
                None => "enum".to_string(),
            })
        } else {
            Some("#define".to_string())
        };

        let sig = if is_enum || me.raw_body.is_empty() {
            me.name.clone()
        } else {
            format!("{}  {}", me.name, truncate_chars(me.raw_body.trim(), 240))
        };

        // Resolve doc comment from definition or typed macro origin (never reading virtual sentinel paths)
        let doc_comment = def_doc_comment.or_else(|| {
            let src_ln = me.source_line?;
            match &me.origin {
                SymbolOrigin::CurrentSnippet => {
                    current_code.and_then(|c| {
                        let (win, rel_ln) = borrow_line_window(c, src_ln, 24, 2);
                        extract_decl_doc_comment(win, rel_ln)
                    })
                }
                SymbolOrigin::CurrentDocument => {
                    peer_code.and_then(|c| {
                        let (win, rel_ln) = borrow_line_window(c, src_ln, 24, 2);
                        extract_decl_doc_comment(win, rel_ln)
                    })
                }
                SymbolOrigin::WorkspaceFile { rel_path } => {
                    let p = Path::new(rel_path);
                    let resolved = if p.is_absolute() {
                        Some(p.to_path_buf())
                    } else {
                        workspace_root
                            .map(|ws| ws.join(p))
                            .filter(|cand| cand.is_file())
                            .or_else(|| {
                                project_root
                                    .map(|pr| pr.join(p))
                                    .filter(|cand| cand.is_file())
                            })
                    }?;
                    let cached = get_or_load_file(&resolved)?;
                    let (win, rel_ln) = borrow_line_window(&cached.content, src_ln, 24, 2);
                    extract_decl_doc_comment(win, rel_ln)
                }
                SymbolOrigin::Sysinc { .. }
                | SymbolOrigin::Toolchain { .. }
                | SymbolOrigin::CliDefine
                | SymbolOrigin::MacroVirtual => None,
            }
        });

        let raw_trimmed = me.raw_body.trim();
        return Some(SymbolPeekInfo {
            kind,
            signature: sig,
            scope_label,
            meta_right,
            meta_tone,
            sub_type: None,
            doc_comment,
            numeric_value: me.numeric_value,
            numeric_raw: if raw_trimmed.is_empty() {
                None
            } else {
                Some(raw_trimmed.to_string())
            },
            language: Some("c".to_string()),
            ..Default::default()
        });
    }

    // 2. Native clangd LSP hover (compiler-exact type, kind, owner & typedef aka!)
    if let Some(parsed) = hover_text.and_then(parse_clangd_hover) {
        let doc_comment = def_doc_comment.clone();

        if parsed.kind == "typedef" || parsed.kind == "struct" || parsed.kind == "union" {
            let def_decl_line = def_text
                .zip(def_rel_line)
                .and_then(|(txt, ln)| borrow_line_window(txt, ln, 0, 0).0.lines().next())
                .unwrap_or("");
            let maybe_struct_typedef = if parsed.kind == "typedef" {
                parsed.signature.contains("struct")
                    || parsed.signature.contains("union")
                    || parsed
                        .aka_type
                        .as_deref()
                        .is_some_and(|a| a.contains("struct") || a.contains("union"))
                    || definition.is_some_and(|d| matches!(d.kind.as_str(), "struct" | "union"))
                    || def_decl_line.contains("struct")
                    || def_decl_line.contains("union")
            } else {
                true
            };
            let struct_hit = if maybe_struct_typedef {
                let span_lines = def_rel_line.zip(def_rel_end_line);
                def_text
                    .and_then(|txt| {
                        compute_single_struct_layout(txt, symbol_name, span_lines, abi, defines)
                    })
                    .or_else(|| {
                        find_struct_layout_in_project(
                            symbol_name,
                            workspace_root,
                            project_root,
                            abi,
                            defines,
                            current_code,
                            peer_code,
                        )
                    })
            } else {
                None
            };
            if let Some(st) = struct_hit {
                let kw = if parsed.kind == "union" { "union" } else { "struct" };
                let is_typedef = parsed.kind == "typedef"
                    || def_decl_line.trim_start().starts_with("typedef");
                let sig = if is_typedef {
                    format!("typedef {kw} {}", st.name)
                } else {
                    format!("{kw} {}", st.name)
                };
                let (struct_fields, struct_fields_omitted) = build_struct_field_preview(&st);
                return Some(SymbolPeekInfo {
                    kind: kw.to_string(),
                    signature: sig,
                    scope_label: def_file_short,
                    meta_right: Some(format_struct_meta(&st, abi)),
                    meta_tone: Some("accent".to_string()),
                    sub_type: None,
                    doc_comment,
                    struct_fields,
                    struct_fields_omitted,
                    ..Default::default()
                });
            }
            if parsed.kind == "typedef" {
                return Some(SymbolPeekInfo {
                    kind: "typedef".to_string(),
                    signature: parsed.signature,
                    scope_label: def_file_short,
                    meta_right: None,
                    meta_tone: None,
                    sub_type: None,
                    doc_comment,
                    ..Default::default()
                });
            }
        }

        if parsed.kind == "field" {
            let struct_name = definition
                .and_then(|d| d.name.split_once('.').map(|(s, _)| s.to_string()))
                .or(parsed.owner.clone())
                .unwrap_or_default();
            let meta_right = if !struct_name.is_empty() {
                def_text
                    .and_then(|txt| {
                        let span_lines = def_rel_line.map(|ln| (ln.saturating_sub(120).max(1), ln + 120));
                        compute_single_struct_layout(txt, &struct_name, span_lines, abi, defines)
                    })
                    .or_else(|| {
                        find_struct_layout_in_project(
                            &struct_name,
                            workspace_root,
                            project_root,
                            abi,
                            defines,
                            current_code,
                            peer_code,
                        )
                    })
                    .and_then(|st| {
                        st.fields
                            .into_iter()
                            .find(|f| !f.is_padding && f.name == symbol_name)
                    })
                    .map(|f| format_field_meta(&f, abi))
            } else {
                None
            };
            let sub_type = resolve_hidden_typedef_sub_type(
                parsed.aka_type.as_deref(),
                true,
                &parsed.signature,
                symbol_name,
                workspace_root,
                project_root,
                current_code,
                peer_code,
            );
            return Some(SymbolPeekInfo {
                kind: "field".to_string(),
                signature: parsed.signature,
                scope_label: if struct_name.is_empty() { None } else { Some(struct_name) },
                meta_tone: meta_right.as_ref().map(|_| "accent".to_string()),
                meta_right,
                sub_type,
                doc_comment,
                ..Default::default()
            });
        }

        if matches!(parsed.kind.as_str(), "param" | "local" | "global") {
            let ast_details = def_text
                .zip(def_rel_line)
                .map(|(txt, ln)| {
                    if parsed.kind == "global" {
                        let (win, rel_ln) = borrow_line_window(txt, ln, 16, 16);
                        inspect_var_decl_ast(win, symbol_name, rel_ln)
                    } else if txt.len() > 32_768 {
                        let (win, rel_ln) = borrow_line_window(txt, ln, 300, 30);
                        inspect_var_decl_ast(win, symbol_name, rel_ln)
                    } else {
                        inspect_var_decl_ast(txt, symbol_name, ln)
                    }
                })
                .unwrap_or_default();

            let signature = if matches!(parsed.kind.as_str(), "local" | "global")
                && !parsed.signature.contains('=')
                && ast_details.full_decl.as_deref().is_some_and(|d| d.contains('='))
            {
                ast_details.full_decl.unwrap()
            } else {
                parsed.signature.clone()
            };

            let enclosing_fn = parsed.owner.clone().or(ast_details.enclosing_fn);
            let sub_type = resolve_hidden_typedef_sub_type(
                parsed.aka_type.as_deref(),
                true,
                &signature,
                symbol_name,
                workspace_root,
                project_root,
                current_code,
                peer_code,
            );

            match parsed.kind.as_str() {
                "param" => {
                    return Some(SymbolPeekInfo {
                        kind: "param".to_string(),
                        signature,
                        scope_label: enclosing_fn.map(|f| format!("{f}(…)")),
                        meta_right: None,
                        meta_tone: None,
                        sub_type,
                        doc_comment,
                        ..Default::default()
                    });
                }
                "local" => {
                    let is_static_or_extern = ast_details.is_static_or_extern
                        || signature.starts_with("static ")
                        || signature.starts_with("extern ");
                    let has_init = ast_details.has_initializer || signature.contains('=');
                    let uninit = !has_init && !is_static_or_extern && ast_details.decl_line.is_some();
                    return Some(SymbolPeekInfo {
                        kind: "local".to_string(),
                        signature,
                        scope_label: enclosing_fn.map(|f| format!("{f} {{ }}")),
                        meta_right: if uninit { Some("uninit".to_string()) } else { None },
                        meta_tone: if uninit { Some("warn".to_string()) } else { None },
                        sub_type,
                        doc_comment,
                        ..Default::default()
                    });
                }
                _ => {
                    // File-scope global / static global
                    let scope_label = def_file_short.clone().or_else(|| Some("global".to_string()));
                    let meta_right = if def_file_short.is_some() {
                        Some("global".to_string())
                    } else {
                        None
                    };
                    return Some(SymbolPeekInfo {
                        kind: "global".to_string(),
                        signature,
                        scope_label,
                        meta_tone: meta_right.as_ref().map(|_| "muted".to_string()),
                        meta_right,
                        sub_type,
                        doc_comment,
                        ..Default::default()
                    });
                }
            }
        }

        if parsed.kind == "fn" {
            return Some(SymbolPeekInfo {
                kind: "fn".to_string(),
                signature: parsed.signature,
                scope_label: def_file_short,
                meta_right: None,
                meta_tone: None,
                sub_type: None,
                doc_comment,
                ..Default::default()
            });
        }
    }

    // 3. Dedicated Assembly & Linker Script Peek (exact file badge, cleaned signature, numeric radices)
    if let Some(def) = definition {
        if def_is_asm || def_is_ld || def.kind == "region" {
            let clean_sig = |raw: &str| -> String {
                let mut s = raw.trim();
                if let Some(idx) = s.find("/*") {
                    s = &s[..idx];
                }
                if let Some(idx) = s.find("//") {
                    s = &s[..idx];
                }
                if def_is_asm {
                    if let Some(idx) = s.find(';') {
                        s = &s[..idx];
                    }
                    if let Some(idx) = s.find('@') {
                        s = &s[..idx];
                    }
                }
                collapse_spaces(s.trim().trim_end_matches(';').trim())
            };
            let sig = clean_sig(&def.signature);
            let eval_info = if def_is_ld || def.kind == "region" {
                def_text.and_then(|txt| eval_linker_symbol_info(txt, &def.name))
            } else if def.kind == "macro" {
                def_text.and_then(|txt| eval_asm_constant_info(txt, &def.name))
            } else {
                None
            };

            let (kind, default_meta, default_tone) = if def.kind == "region" {
                ("struct".to_string(), Some("MEMORY".to_string()), Some("accent".to_string()))
            } else if def.kind == "label" {
                ("fn".to_string(), Some("local".to_string()), Some("muted".to_string()))
            } else if def.kind == "function" {
                ("fn".to_string(), Some("asm".to_string()), Some("muted".to_string()))
            } else if def.kind == "macro" {
                (
                    "macro".to_string(),
                    Some(if def_is_ld { "linker" } else { "asm" }.to_string()),
                    Some("muted".to_string()),
                )
            } else {
                (
                    "global".to_string(),
                    Some(if def_is_ld { "linker" } else { "asm" }.to_string()),
                    Some("muted".to_string()),
                )
            };

            let meta_right = eval_info
                .as_ref()
                .and_then(|e| e.meta_right.clone())
                .or(default_meta);
            let meta_tone = if def.kind == "region" {
                Some("accent".to_string())
            } else {
                meta_right.as_ref().and(default_tone)
            };

            return Some(SymbolPeekInfo {
                kind,
                signature: if sig.is_empty() { def.name.clone() } else { sig },
                scope_label: def_file_short.or_else(|| {
                    Some(if def_is_ld || def.kind == "region" { "linker" } else { "asm" }.to_string())
                }),
                meta_right,
                meta_tone,
                sub_type: None,
                doc_comment: def_doc_comment,
                numeric_value: eval_info.as_ref().and_then(|e| e.numeric_value),
                numeric_raw: eval_info.and_then(|e| e.numeric_raw),
                language: Some(if def_is_ld || def.kind == "region" { "ld" } else { "asm" }.to_string()),
                ..Default::default()
            });
        }
    }

    // 4. Tree-sitter AST fallback (for free unanchored snippets or when clangd is unavailable)
    let def = definition?;
    match def.kind.as_str() {
        "struct" | "union" => {
            let span_lines = def_rel_line.zip(def_rel_end_line);
            let layout = def_text
                .and_then(|txt| {
                    compute_single_struct_layout(txt, &def.name, span_lines, abi, defines)
                })
                .or_else(|| {
                    find_struct_layout_in_project(
                        &def.name,
                        workspace_root,
                        project_root,
                        abi,
                        defines,
                        current_code,
                        peer_code,
                    )
                });
            let is_typedef = def.signature.trim_start().starts_with("typedef");
            let sig = if is_typedef {
                format!("typedef {} {}", def.kind, def.name)
            } else {
                format!("{} {}", def.kind, def.name)
            };
            let meta_right = layout.as_ref().map(|st| format_struct_meta(st, abi));
            let (struct_fields, struct_fields_omitted) = layout
                .as_ref()
                .map(build_struct_field_preview)
                .unwrap_or((None, None));
            Some(SymbolPeekInfo {
                kind: def.kind.clone(),
                signature: sig,
                scope_label: def_file_short,
                meta_tone: meta_right.as_ref().map(|_| "accent".to_string()),
                meta_right,
                sub_type: None,
                doc_comment: def_doc_comment,
                struct_fields,
                struct_fields_omitted,
                ..Default::default()
            })
        }
        "field" => {
            let (struct_name, field_name) = def
                .name
                .split_once('.')
                .unwrap_or(("", symbol_name));
            let sig = strip_decl_initializer(&def.signature);
            let sig = if sig.is_empty() { def.name.clone() } else { sig };
            let meta_right = if !struct_name.is_empty() {
                def_text
                    .and_then(|txt| {
                        let span_lines = def_rel_line.map(|ln| (ln.saturating_sub(120).max(1), ln + 120));
                        compute_single_struct_layout(txt, struct_name, span_lines, abi, defines)
                    })
                    .or_else(|| {
                        find_struct_layout_in_project(
                            struct_name,
                            workspace_root,
                            project_root,
                            abi,
                            defines,
                            current_code,
                            peer_code,
                        )
                    })
                    .and_then(|st| {
                        st.fields
                            .into_iter()
                            .find(|f| !f.is_padding && f.name == field_name)
                    })
                    .map(|f| format_field_meta(&f, abi))
            } else {
                None
            };
            let sub_type = resolve_hidden_typedef_sub_type(
                None,
                false,
                &sig,
                field_name,
                workspace_root,
                project_root,
                current_code,
                peer_code,
            );
            Some(SymbolPeekInfo {
                kind: "field".to_string(),
                signature: sig,
                scope_label: if struct_name.is_empty() {
                    None
                } else {
                    Some(struct_name.to_string())
                },
                meta_tone: meta_right.as_ref().map(|_| "accent".to_string()),
                meta_right,
                sub_type,
                doc_comment: def_doc_comment,
                ..Default::default()
            })
        }
        "local" | "parameter" | "variable" => {
            let ast_details = def_text
                .zip(def_rel_line)
                .map(|(txt, ln)| {
                    if def.kind == "variable" {
                        let (win, rel_ln) = borrow_line_window(txt, ln, 16, 16);
                        inspect_var_decl_ast(win, &def.name, rel_ln)
                    } else if txt.len() > 32_768 {
                        let (win, rel_ln) = borrow_line_window(txt, ln, 300, 30);
                        inspect_var_decl_ast(win, &def.name, rel_ln)
                    } else {
                        inspect_var_decl_ast(txt, &def.name, ln)
                    }
                })
                .unwrap_or_default();

            let is_param = def.kind == "parameter" || ast_details.is_param;
            let is_global = !is_param && (def.kind == "variable" || ast_details.is_global);

            let sig = if is_param {
                ast_details
                    .full_decl
                    .or_else(|| extract_param_decl(&def.signature, &def.name))
                    .unwrap_or_else(|| strip_decl_initializer(&def.signature))
            } else {
                ast_details
                    .full_decl
                    .unwrap_or_else(|| format_decl_preserving_init(&def.signature))
            };
            let sig = if sig.is_empty() { def.name.clone() } else { sig };
            let sub_type = resolve_hidden_typedef_sub_type(
                None,
                false,
                &sig,
                &def.name,
                workspace_root,
                project_root,
                current_code,
                peer_code,
            );

            if is_param {
                Some(SymbolPeekInfo {
                    kind: "param".to_string(),
                    signature: sig,
                    scope_label: ast_details.enclosing_fn.map(|f| format!("{f}(…)")),
                    meta_right: None,
                    meta_tone: None,
                    sub_type,
                    doc_comment: def_doc_comment,
                    ..Default::default()
                })
            } else if is_global {
                let scope_label = def_file_short.clone().or_else(|| Some("global".to_string()));
                let meta_right = if def_file_short.is_some() {
                    Some("global".to_string())
                } else {
                    None
                };
                Some(SymbolPeekInfo {
                    kind: "global".to_string(),
                    signature: sig,
                    scope_label,
                    meta_tone: meta_right.as_ref().map(|_| "muted".to_string()),
                    meta_right,
                    sub_type,
                    doc_comment: def_doc_comment,
                    ..Default::default()
                })
            } else {
                let is_static_or_extern = ast_details.is_static_or_extern
                    || sig.starts_with("static ")
                    || sig.starts_with("extern ");
                let has_init = ast_details.has_initializer || sig.contains('=');
                let uninit = !has_init && !is_static_or_extern;
                Some(SymbolPeekInfo {
                    kind: "local".to_string(),
                    signature: sig,
                    scope_label: ast_details.enclosing_fn.map(|f| format!("{f} {{ }}")),
                    meta_right: if uninit { Some("uninit".to_string()) } else { None },
                    meta_tone: if uninit { Some("warn".to_string()) } else { None },
                    sub_type,
                    doc_comment: def_doc_comment,
                    ..Default::default()
                })
            }
        }
        "function" | "declaration" => {
            let sig = collapse_spaces(
                def.signature
                    .trim()
                    .trim_end_matches('{')
                    .trim_end_matches(';')
                    .trim(),
            );
            Some(SymbolPeekInfo {
                kind: "fn".to_string(),
                signature: if sig.is_empty() { def.name.clone() } else { sig },
                scope_label: def_file_short,
                meta_right: None,
                meta_tone: None,
                sub_type: None,
                doc_comment: def_doc_comment,
                ..Default::default()
            })
        }
        "enum" => Some(SymbolPeekInfo {
            kind: "enum".to_string(),
            signature: format!("enum {}", def.name),
            scope_label: def_file_short,
            meta_right: None,
            meta_tone: None,
            sub_type: None,
            doc_comment: def_doc_comment,
            ..Default::default()
        }),
        "typedef" => {
            let sig = strip_comments_only(&def.signature);
            Some(SymbolPeekInfo {
                kind: "typedef".to_string(),
                signature: if sig.is_empty() { def.name.clone() } else { sig },
                scope_label: def_file_short,
                meta_right: None,
                meta_tone: None,
                sub_type: None,
                doc_comment: def_doc_comment,
                ..Default::default()
            })
        }
        _ => {
            let sig = strip_decl_initializer(&def.signature);
            Some(SymbolPeekInfo {
                kind: def.kind.clone(),
                signature: if sig.is_empty() { def.name.clone() } else { sig },
                scope_label: def_file_short,
                meta_right: None,
                meta_tone: None,
                sub_type: None,
                doc_comment: def_doc_comment,
                ..Default::default()
            })
        }
    }
}
