use crate::{
    cache::{get_or_load_file, normalize_cache_path, scan_project_files, CachedFile},
    clangd::LspDefinitionInfo,
    symbols::{is_asm_local_label, is_asm_path, is_linker_path},
    with_parser, SupportedLang,
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    rel_path: String,
    line: usize,
    // One-based UTF-16 column, shared with the browser and editor.
    col: usize,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    display: Option<String>,
    definition: bool,
    semantic: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    symbol_kind: Option<String>,
}

fn typedef_display(mut node: tree_sitter::Node, line: &str, name: &str) -> Option<String> {
    if !line.trim_start().starts_with('}') {
        return None;
    }
    while let Some(parent) = node.parent() {
        if parent.kind() == "type_definition" {
            let ty = parent.child_by_field_name("type")?;
            let kw = match ty.kind() {
                "struct_specifier" => "struct",
                "union_specifier" => "union",
                "enum_specifier" => "enum",
                _ => return None,
            };
            return Some(format!("typedef {kw} {name}"));
        }
        node = parent;
    }
    None
}

fn declaration(mut node: tree_sitter::Node) -> bool {
    while let Some(parent) = node.parent() {
        let field = match parent.kind() {
            "preproc_def"
            | "preproc_function_def"
            | "enumerator"
            | "struct_specifier"
            | "union_specifier"
            | "enum_specifier"
            | "class_specifier" => "name",
            "declaration"
            | "field_declaration"
            | "parameter_declaration"
            | "type_definition"
            | "function_definition"
            | "init_declarator" => "declarator",
            kind if kind.ends_with("_declarator") => {
                node = parent;
                continue;
            }
            _ => return false,
        };
        let mut cursor = parent.walk();
        return parent
            .children_by_field_name(field, &mut cursor)
            .any(|child| child == node);
    }
    false
}

pub fn valid_symbol(name: &str) -> bool {
    if is_asm_local_label(name) {
        return true;
    }
    !name.is_empty() && !name.as_bytes()[0].is_ascii_digit()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !"if else while for do switch case break default continue return goto sizeof void int char short long unsigned signed float double static const volatile struct union enum typedef class auto true false nullptr asm typeof alignas alignof static_assert thread_local noexcept decltype _Alignas _Alignof _Static_assert _Atomic _Noreturn _Thread_local __attribute__ __attribute __packed __weak __inline __inline__ __forceinline __asm __asm__ __volatile__ __const__ __restrict __restrict__ __typeof __typeof__ __alignof __alignof__ __extension__ __declspec __noreturn __align".split_whitespace().any(|k| k == name)
}

// Tree-sitter exposes the entire macro replacement list as one opaque node.
fn macro_literal_at(body: &str, byte: usize) -> bool {
    static LITERALS: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let literals = LITERALS.get_or_init(|| {
        regex::Regex::new(r#"(?s)/\*.*?(?:\*/|\z)|//[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'"#)
            .expect("valid C literal pattern")
    });
    literals.find_iter(body).any(|m| m.range().contains(&byte))
}

fn is_gnu_asm_operand_alias(node: tree_sitter::Node) -> bool {
    node.parent().is_some_and(|p| {
        matches!(
            p.kind(),
            "gnu_asm_output_operand" | "gnu_asm_input_operand"
        ) && p.child_by_field_name("symbol") == Some(node)
    })
}

fn is_gnu_asm_template_string(mut node: tree_sitter::Node) -> bool {
    if !matches!(node.kind(), "string_content" | "string_literal") {
        return false;
    }
    while let Some(parent) = node.parent() {
        if parent.kind() == "gnu_asm_expression" {
            return parent.child_by_field_name("assembly_code") == Some(node);
        }
        if matches!(parent.kind(), "string_literal" | "concatenated_string") {
            node = parent;
            continue;
        }
        return false;
    }
    false
}

fn infer_c_definition_kind(mut node: tree_sitter::Node, is_keil_asm_fn: bool) -> Option<&'static str> {
    if is_keil_asm_fn {
        return Some("function");
    }
    while let Some(parent) = node.parent() {
        match parent.kind() {
            "preproc_def" | "preproc_function_def" => return Some("preproc"),
            "enumerator" => return Some("preproc"),
            "struct_specifier" | "union_specifier" | "enum_specifier" | "class_specifier" | "type_definition" => {
                return Some("type");
            }
            "function_definition" => return Some("function"),
            "function_declarator" => {
                node = parent;
                continue;
            }
            "field_declaration" => return Some("property"),
            "parameter_declaration" => return Some("parameter"),
            "declaration" => {
                if parent
                    .child_by_field_name("declarator")
                    .is_some_and(|d| d.kind() == "function_declarator")
                {
                    return Some("function");
                }
                return Some(if is_local_c_declaration(node) {
                    "variable"
                } else {
                    "global"
                });
            }
            kind if kind.ends_with("_declarator") || kind == "init_declarator" => {
                node = parent;
                continue;
            }
            _ => return None,
        }
    }
    None
}

fn infer_asm_definition_kind(masked_line: &str, start: usize) -> &'static str {
    let before = masked_line[..start].trim().to_ascii_lowercase();
    if matches!(
        before.as_str(),
        ".equ" | ".set" | ".equiv" | ".macro" | "#define" | "# define"
    ) {
        "preproc"
    } else {
        "function"
    }
}

fn is_local_c_declaration(mut node: tree_sitter::Node) -> bool {
    while let Some(parent) = node.parent() {
        match parent.kind() {
            "parameter_declaration" => return true,
            "declaration" => {
                let mut anc = parent.parent();
                while let Some(a) = anc {
                    if a.kind() == "compound_statement" {
                        return true;
                    }
                    anc = a.parent();
                }
                return false;
            }
            kind if kind.ends_with("_declarator") || kind == "init_declarator" => {
                node = parent;
            }
            _ => break,
        }
    }
    false
}

fn mask_asm_ld_text(text: &str, is_asm: bool) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut in_block = false;
    let mut in_line_comment = false;
    let mut in_str: Option<u8> = None;
    let mut seen_non_ws_on_line = false;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\n' || b == b'\r' {
            if b == b'\n' {
                in_line_comment = false;
                in_str = None;
                seen_non_ws_on_line = false;
            }
            out.push(b as char);
            i += 1;
            continue;
        }
        if in_block {
            if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                in_block = false;
                out.push(' ');
                out.push(' ');
                i += 2;
            } else if b < 0x80 {
                out.push(' ');
                i += 1;
            } else {
                let ch = text[i..].chars().next().unwrap();
                for _ in 0..ch.len_utf16() {
                    out.push(' ');
                }
                i += ch.len_utf8();
            }
            continue;
        }
        if in_line_comment {
            if b < 0x80 {
                out.push(' ');
                i += 1;
            } else {
                let ch = text[i..].chars().next().unwrap();
                for _ in 0..ch.len_utf16() {
                    out.push(' ');
                }
                i += ch.len_utf8();
            }
            continue;
        }
        if let Some(q) = in_str {
            if b == b'\\' && i + 1 < bytes.len() {
                out.push(' ');
                out.push(' ');
                i += 2;
                continue;
            }
            if b == q {
                in_str = None;
            }
            if b < 0x80 {
                out.push(' ');
                i += 1;
            } else {
                let ch = text[i..].chars().next().unwrap();
                for _ in 0..ch.len_utf16() {
                    out.push(' ');
                }
                i += ch.len_utf8();
            }
            continue;
        }

        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            in_block = true;
            out.push(' ');
            out.push(' ');
            i += 2;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            in_line_comment = true;
            out.push(' ');
            out.push(' ');
            i += 2;
            continue;
        }
        if (b == b';' && (is_asm || !seen_non_ws_on_line)) || (is_asm && b == b'@') {
            in_line_comment = true;
            out.push(' ');
            i += 1;
            continue;
        }
        if is_asm && b == b'#' {
            if !seen_non_ws_on_line {
                let rest = text[i + 1..].trim_start();
                let is_preproc = [
                    "include", "define", "undef", "ifdef", "ifndef", "if", "elif", "else",
                    "endif", "pragma", "error", "warning", "line",
                ]
                .iter()
                .any(|kw| {
                    rest.starts_with(kw)
                        && rest
                            .as_bytes()
                            .get(kw.len())
                            .map_or(true, |&c| !(c.is_ascii_alphanumeric() || c == b'_'))
                });
                if !is_preproc {
                    in_line_comment = true;
                    out.push(' ');
                    i += 1;
                    continue;
                }
            } else if matches!(bytes.get(i + 1), None | Some(b' ') | Some(b'\t') | Some(b'#') | Some(b'\r') | Some(b'\n')) {
                in_line_comment = true;
                out.push(' ');
                i += 1;
                continue;
            }
        }
        if b == b'"' || b == b'\'' {
            in_str = Some(b);
            seen_non_ws_on_line = true;
            out.push(' ');
            i += 1;
            continue;
        }
        if !b.is_ascii_whitespace() {
            seen_non_ws_on_line = true;
        }
        if b < 0x80 {
            out.push(b as char);
            i += 1;
        } else {
            let ch = text[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn is_asm_definition_at(masked_line: &str, start: usize, end: usize) -> bool {
    let before = masked_line[..start].trim();
    let after = masked_line[end..].trim_start();
    // `Name:` label definition
    if before.is_empty() && after.starts_with(':') {
        return true;
    }
    // `Name PROC` / `Name EQU` / `Name SETA` / `Name MACRO` / `Name RN` / `Name =`
    if before.is_empty() {
        let next_word = after
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '=')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            next_word.as_str(),
            "proc" | "equ" | "seta" | "setl" | "sets" | "macro" | "rn" | "="
        ) {
            return true;
        }
    }
    // `.equ Name, ...` / `.set Name, ...` / `.equiv Name, ...` / `.macro Name` / `#define Name`
    let before_l = before.to_ascii_lowercase();
    if matches!(
        before_l.as_str(),
        ".equ" | ".set" | ".equiv" | ".macro" | "#define" | "# define"
    ) {
        return true;
    }
    false
}

fn is_ld_definition_at(masked_line: &str, start: usize, end: usize) -> bool {
    let before = masked_line[..start].trim();
    let after = masked_line[end..].trim_start();
    // Direct assignment `Name = ...` (not `==`)
    if before.is_empty() && after.starts_with('=') && !after.starts_with("==") {
        return true;
    }
    // `PROVIDE(Name = ...)` / `PROVIDE_HIDDEN(Name = ...)`
    let before_u = before.to_ascii_uppercase();
    if (before_u.ends_with("PROVIDE(")
        || before_u.ends_with("PROVIDE (")
        || before_u.ends_with("PROVIDE_HIDDEN(")
        || before_u.ends_with("PROVIDE_HIDDEN ("))
        && after.starts_with('=')
        && !after.starts_with("==")
    {
        return true;
    }
    // IAR ICF: `define [exported] symbol|region|block Name`
    let before_l = before.to_ascii_lowercase();
    if before_l.starts_with("define ")
        && (before_l.ends_with(" symbol")
            || before_l.ends_with(" region")
            || before_l.ends_with(" block"))
    {
        return true;
    }
    // `MEMORY` region: `FLASH (rx) : ORIGIN = ...`
    if before.is_empty() && after.contains(':') {
        let after_u = after.to_ascii_uppercase();
        if after_u.contains("ORIGIN") || after_u.contains("ORG") || after_u.contains("LENGTH") {
            return true;
        }
    }
    // Keil scatter region: `LR_IROM1 0x08000000 0x00100000 {`
    if before.is_empty()
        && after.ends_with('{')
        && !after.contains('=')
        && (after.starts_with("0x") || after.starts_with("0X") || after.starts_with('+'))
    {
        return true;
    }
    false
}

fn scan_asm_or_ld_cached(
    cf: &CachedFile,
    rel: &str,
    name: &str,
    is_asm: bool,
    out: &mut Vec<Reference>,
) {
    let text = cf.content.as_str();
    if !text.contains(name) {
        return;
    }
    let masked = mask_asm_ld_text(text, is_asm);
    for (row, (raw_line, masked_line)) in text
        .split('\n')
        .zip(masked.split('\n'))
        .enumerate()
    {
        let raw_clean = raw_line.trim_end_matches('\r');
        let masked_clean = masked_line.trim_end_matches('\r');
        let is_local_dot_label = is_asm && is_asm_local_label(name);
        for (i, _) in masked_clean.match_indices(name) {
            let end = i + name.len();
            let prev_char = masked_clean[..i].chars().next_back();
            let next_char = masked_clean[end..].chars().next();
            if [prev_char, next_char]
                .into_iter()
                .flatten()
                .any(|c| c.is_alphanumeric() || c == '_')
            {
                continue;
            }
            if is_local_dot_label {
                if matches!(prev_char, Some('.' | '%')) || matches!(next_char, Some('.' | '$')) {
                    continue;
                }
            } else if matches!(prev_char, Some('.' | '%')) {
                // Skip `.directive` / `.section` names (preceded by `.`) and `%function`/`%object`
                continue;
            }
            let col = masked_clean[..i].encode_utf16().count() + 1;
            let is_def = if is_asm {
                is_asm_definition_at(masked_clean, i, end)
            } else {
                is_ld_definition_at(masked_clean, i, end)
            };
            out.push(Reference {
                rel_path: rel.to_owned(),
                line: row + 1,
                col,
                text: raw_clean.to_owned(),
                display: None,
                definition: is_def,
                semantic: false,
                symbol_kind: if is_def {
                    Some(
                        if is_asm {
                            infer_asm_definition_kind(masked_clean, i)
                        } else {
                            "global"
                        }
                        .to_string(),
                    )
                } else {
                    None
                },
            });
        }
    }
}

fn scan_cached(
    cf: &CachedFile,
    rel: &str,
    name: &str,
    positions: Option<&BTreeSet<(usize, usize)>>,
    out: &mut Vec<Reference>,
) -> bool {
    let text = cf.content.as_str();
    if !text.contains(name) {
        return false;
    }
    if positions.is_none() {
        if is_asm_path(&cf.path) {
            scan_asm_or_ld_cached(cf, rel, name, true, out);
            return false;
        }
        if is_linker_path(&cf.path) {
            scan_asm_or_ld_cached(cf, rel, name, false, out);
            return false;
        }
    }
    let lang = match cf
        .path
        .extension()
        .and_then(|e| e.to_str())
        .and_then(SupportedLang::from_alias)
    {
        Some(SupportedLang::C) => SupportedLang::C,
        _ => SupportedLang::Cpp,
    };
    let Some(tree) = with_parser(lang, |parser| parser.parse(text, None)).flatten() else {
        return false;
    };
    let mut saw_local_def = false;
    let mut offset = 0;
    for (row, raw) in text.split_inclusive('\n').enumerate() {
        let line = raw.trim_end_matches(['\r', '\n']);
        for (i, _) in line.match_indices(name) {
            let end = i + name.len();
            if [line[..i].chars().next_back(), line[end..].chars().next()]
                .into_iter()
                .flatten()
                .any(|c| c.is_alphanumeric() || c == '_')
            {
                continue;
            }
            let col = line[..i].encode_utf16().count() + 1;
            if positions.is_some_and(|p| !p.contains(&(row + 1, col))) {
                continue;
            }
            let Some(node) = tree
                .root_node()
                .descendant_for_byte_range(offset + i, offset + end)
            else {
                continue;
            };
            if is_gnu_asm_operand_alias(node) {
                continue;
            }
            let in_inline_asm_str = is_gnu_asm_template_string(node);
            if in_inline_asm_str {
                let prev_ch = line[..i].chars().next_back();
                let next_ch = line[end..].chars().next();
                if matches!(prev_ch, Some('[' | '%' | '.')) || matches!(next_ch, Some(']')) {
                    continue;
                }
            }
            if positions.is_none()
                && !node.kind().ends_with("identifier")
                && node.kind() != "primitive_type"
                && node.kind() != "preproc_arg"
                && !in_inline_asm_str
            {
                continue;
            }
            if node.kind() == "preproc_arg"
                && macro_literal_at(&text[node.byte_range()], offset + i - node.start_byte())
            {
                continue;
            }
            let is_keil_asm_fn_def = !in_inline_asm_str
                && line.trim_start().starts_with("__asm")
                && line[end..].trim_start().starts_with('(');
            let is_def = !in_inline_asm_str && (declaration(node) || is_keil_asm_fn_def);
            if is_def && is_local_c_declaration(node) {
                saw_local_def = true;
            }
            out.push(Reference {
                rel_path: rel.to_owned(),
                line: row + 1,
                col,
                text: line.to_owned(),
                display: if is_def {
                    typedef_display(node, line, name)
                } else {
                    None
                },
                definition: is_def,
                semantic: positions.is_some(),
                symbol_kind: if is_def {
                    infer_c_definition_kind(node, is_keil_asm_fn_def).map(|s| s.to_string())
                } else {
                    None
                },
            });
        }
        offset += raw.len();
    }
    saw_local_def
}

fn scan_inline_asm_refs_cached(
    cf: &CachedFile,
    rel: &str,
    name: &str,
    out: &mut Vec<Reference>,
) {
    let text = cf.content.as_str();
    if !text.contains(name) || !text.contains("asm") {
        return;
    }
    let lang = match cf
        .path
        .extension()
        .and_then(|e| e.to_str())
        .and_then(SupportedLang::from_alias)
    {
        Some(SupportedLang::C) => SupportedLang::C,
        _ => SupportedLang::Cpp,
    };
    let Some(tree) = with_parser(lang, |parser| parser.parse(text, None)).flatten() else {
        return;
    };
    let mut offset = 0;
    for (row, raw) in text.split_inclusive('\n').enumerate() {
        let line = raw.trim_end_matches(['\r', '\n']);
        for (i, _) in line.match_indices(name) {
            let end = i + name.len();
            if [line[..i].chars().next_back(), line[end..].chars().next()]
                .into_iter()
                .flatten()
                .any(|c| c.is_alphanumeric() || c == '_')
            {
                continue;
            }
            let Some(node) = tree
                .root_node()
                .descendant_for_byte_range(offset + i, offset + end)
            else {
                continue;
            };
            if !is_gnu_asm_template_string(node) {
                continue;
            }
            let prev_ch = line[..i].chars().next_back();
            let next_ch = line[end..].chars().next();
            if matches!(prev_ch, Some('[' | '%' | '.')) || matches!(next_ch, Some(']')) {
                continue;
            }
            let col = line[..i].encode_utf16().count() + 1;
            out.push(Reference {
                rel_path: rel.to_owned(),
                line: row + 1,
                col,
                text: line.to_owned(),
                display: None,
                definition: false,
                semantic: false,
                symbol_kind: None,
            });
        }
        offset += raw.len();
    }
}

pub fn find_references(
    root: &Path,
    project: &Path,
    name: &str,
    locations: &[LspDefinitionInfo],
) -> Vec<Reference> {
    find_references_scoped(root, project, name, locations, None)
}

fn rel_within_roots(path: &Path, ws_base: &Path, project_base: &Path) -> Option<String> {
    let rel = if let Ok(r) = path.strip_prefix(ws_base) {
        r.to_string_lossy().replace('\\', "/")
    } else if project_base != ws_base {
        let r = path.strip_prefix(project_base).ok()?;
        let sub = r.to_string_lossy().replace('\\', "/");
        if let Some(proj_name) = project_base.file_name().and_then(|n| n.to_str()) {
            format!("{proj_name}/{sub}")
        } else {
            sub
        }
    } else {
        return None;
    };
    Some(rel.trim_start_matches("./").to_string())
}

pub fn find_references_scoped(
    root: &Path,
    project: &Path,
    name: &str,
    locations: &[LspDefinitionInfo],
    origin_file: Option<&Path>,
) -> Vec<Reference> {
    let mut out = Vec::new();
    if !valid_symbol(name) {
        return out;
    }
    let Ok(base) = root.canonicalize().map(|p| normalize_cache_path(&p)) else {
        return out;
    };
    let project_base = project
        .canonicalize()
        .map(|p| normalize_cache_path(&p))
        .unwrap_or_else(|_| base.clone());
    if is_asm_local_label(name) {
        if let Some(origin) = origin_file {
            if let Ok(canon) = origin.canonicalize().map(|p| normalize_cache_path(&p)) {
                if is_asm_path(&canon) {
                    if let (Some(rel), Some(cf)) = (
                        rel_within_roots(&canon, &base, &project_base),
                        get_or_load_file(&canon),
                    ) {
                        scan_asm_or_ld_cached(&cf, &rel, name, true, &mut out);
                    }
                }
            }
        }
        return out;
    }
    let mut files = BTreeMap::<_, BTreeSet<_>>::new();
    for location in locations {
        if let Ok(path) = Path::new(&location.file_path)
            .canonicalize()
            .map(|p| normalize_cache_path(&p))
        {
            if rel_within_roots(&path, &base, &project_base).is_some() {
                files
                    .entry(path)
                    .or_default()
                    .insert((location.line, location.col));
            }
        }
    }
    let mut saw_local_c_def = false;
    for (path, positions) in files {
        let Some(rel) = rel_within_roots(&path, &base, &project_base) else {
            continue;
        };
        if let Some(cf) = get_or_load_file(&path) {
            if scan_cached(&cf, &rel, name, Some(&positions), &mut out) {
                saw_local_c_def = true;
            }
        }
    }
    if !out.is_empty() {
        // clangd only indexes C/C++ AST declarations/expressions; append cross-language ASM,
        // Linker Script, and C inline-asm template occurrences for non-local symbols.
        if !saw_local_c_def {
            let mut seen_hits: BTreeSet<(String, usize, usize)> = out
                .iter()
                .map(|r| (r.rel_path.clone(), r.line, r.col))
                .collect();
            let scanned = scan_project_files(&project_base);
            for cf in scanned.ref_files.iter() {
                let Some(rel) = rel_within_roots(&cf.path, &base, &project_base) else {
                    continue;
                };
                if is_asm_path(&cf.path) || is_linker_path(&cf.path) {
                    let mut extra = Vec::new();
                    scan_cached(cf, &rel, name, None, &mut extra);
                    for r in extra {
                        if seen_hits.insert((r.rel_path.clone(), r.line, r.col)) {
                            out.push(r);
                        }
                    }
                } else if cf.content.contains(name) && cf.content.contains("asm") {
                    let mut extra = Vec::new();
                    scan_inline_asm_refs_cached(cf, &rel, name, &mut extra);
                    for r in extra {
                        if seen_hits.insert((r.rel_path.clone(), r.line, r.col)) {
                            out.push(r);
                        }
                    }
                }
            }
        }
        return out;
    }
    let scanned = scan_project_files(&project_base);
    for cf in scanned.ref_files.iter() {
        if let Some(rel) = rel_within_roots(&cf.path, &base, &project_base) {
            scan_cached(cf, &rel, name, None, &mut out);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn definition_and_references_beyond_the_palette_limit() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for n in 0..245 {
            fs::write(root.join(format!("driver_{n:03}.h")), "// header").unwrap();
        }
        let name = "HAL_TIMEx_MasterConfigSynchronization_for_long_project_symbol";
        fs::write(root.join("zz.cxx"), format!("void {name}() {{}}\nvoid f() {{ {name}(); }}")).unwrap();
        let def = crate::symbols::find_symbol_in_project(root, None, name, None, "cpp").unwrap();
        assert_eq!(def.start_line, 1);
        assert_eq!(find_references(root, root, name, &[]).len(), 2);
    }

    #[test]
    fn finds_definitions_and_uses_across_c_and_cpp() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(
            root.join("driver.h"),
            "#define ENABLE 1\nenum Mode { ON = ENABLE };\nstruct Port { int pin; };",
        )
        .unwrap();
        fs::write(
            root.join("driver.cpp"),
            "int read(Port p) { return p.pin + ON; }",
        )
        .unwrap();
        for symbol in ["pin", "ON", "ENABLE", "Port"] {
            let hits = find_references(root, root, symbol, &[]);
            assert_eq!(hits.len(), 2, "{symbol}: {hits:?}");
            assert_eq!(
                hits.iter().filter(|hit| hit.definition).count(),
                1,
                "{symbol}: {hits:?}"
            );
        }
    }

    #[test]
    fn ignores_quoted_macro_text_but_finds_macro_uses() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(
            tmp.path().join("pins.h"),
            "#define LABEL \"pin\"\n#define READ() (pin + 1)\n#define LOG() print(\"pin\", pin)\n",
        )
        .unwrap();
        let hits = find_references(tmp.path(), tmp.path(), "pin", &[]);
        assert_eq!(hits.iter().map(|h| h.line).collect::<Vec<_>>(), [2, 3]);
    }

    #[test]
    fn filters_noise_and_preserves_utf16_occurrences() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let path = root.join("a.c");
        fs::write(
            &path,
            "int pin; // pin\r\n/* pin */ char *s=\"pin\";\nint pin2;\nvoid f(){ /*🌙*/ pin=pin; }",
        )
        .unwrap();
        let hits = find_references(root, root, "pin", &[]);
        assert_eq!(hits.len(), 3);
        assert!(hits[0].definition);
        assert_eq!((hits[1].line, hits[1].col), (4, 18));
        let loc = LspDefinitionInfo {
            file_path: path.to_string_lossy().into_owned(),
            line: 4,
            col: 18,
        };
        let exact = find_references(root, root, "pin", &[loc]);
        assert_eq!(exact.len(), 1);
        assert!(exact[0].semantic);
        assert!(find_references(root, root, "int", &[]).is_empty());
    }

    #[test]
    fn finds_cross_language_references_across_c_asm_and_linker_scripts() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let c_path = root.join("main.c");
        fs::write(
            &c_path,
            "extern unsigned _estack;\nvoid FOC_Step(void) { int local_x = (int)_estack; (void)local_x; }\n",
        )
        .unwrap();
        fs::write(
            root.join("startup.S"),
            "; _estack comment ignored\nReset_Handler:\n  ldr r0, =_estack\n  bl FOC_Step\n  mov r1, #local_x\n",
        )
        .unwrap();
        fs::write(
            root.join("flash.ld"),
            "ENTRY(Reset_Handler)\n_estack = ORIGIN(RAM) + LENGTH(RAM); /* _estack */\n",
        )
        .unwrap();

        // 1. `_estack` found in .c, .S, and .ld with `.ld` assignment marked as definition
        let estack_hits = find_references(root, root, "_estack", &[]);
        assert_eq!(estack_hits.len(), 4, "{estack_hits:?}");
        assert!(estack_hits.iter().any(|h| h.rel_path == "flash.ld" && h.definition));
        assert!(estack_hits.iter().any(|h| h.rel_path == "startup.S" && !h.definition));

        // 2. `Reset_Handler` found in .S (definition) and .ld (reference)
        let reset_hits = find_references(root, root, "Reset_Handler", &[]);
        assert_eq!(reset_hits.len(), 2, "{reset_hits:?}");
        assert!(reset_hits.iter().any(|h| h.rel_path == "startup.S" && h.definition));
        assert!(reset_hits.iter().any(|h| h.rel_path == "flash.ld" && !h.definition));

        // 3. When clangd supplies C-only hits for non-local `FOC_Step`, ASM reference is still appended
        let clangd_foc = vec![LspDefinitionInfo {
            file_path: c_path.to_string_lossy().into_owned(),
            line: 2,
            col: 6,
        }];
        let foc_hits = find_references(root, root, "FOC_Step", &clangd_foc);
        assert_eq!(foc_hits.len(), 2, "{foc_hits:?}");
        assert!(foc_hits.iter().any(|h| h.rel_path == "startup.S" && !h.definition));

        // 4. When clangd supplies C-only hits for local variable `local_x`, ASM is NOT falsely appended
        let clangd_local = vec![LspDefinitionInfo {
            file_path: c_path.to_string_lossy().into_owned(),
            line: 2,
            col: 27,
        }];
        let local_hits = find_references(root, root, "local_x", &clangd_local);
        assert_eq!(local_hits.len(), 1, "{local_hits:?}");
    }

    #[test]
    fn scopes_gas_local_dot_l_labels_to_origin_file_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let a = root.join("startup_a.S");
        let b = root.join("startup_b.S");
        fs::write(
            &a,
            "Reset_Handler:\n  bge .Lenter_main\n.Lenter_main:\n  bl main\n",
        )
        .unwrap();
        fs::write(&b, "Other:\n.Lenter_main:\n  bx lr\n").unwrap();

        let hits = find_references_scoped(root, root, ".Lenter_main", &[], Some(&a));
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert!(hits.iter().all(|h| h.rel_path == "startup_a.S"));
        assert_eq!(hits.iter().filter(|h| h.definition).count(), 1);
    }

    #[test]
    fn tracks_inline_asm_calls_and_excludes_operand_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let c_path = root.join("foc.c");
        fs::write(
            &c_path,
            r#"void FOC_Step(void) {}
unsigned test_asm(unsigned pm_val) {
    unsigned pm = 0;
    __asm__ __volatile__(
        "mrs %[pm], primask\n\t"
        "bl  FOC_Step\n\t"
        : [pm] "=&r"(pm)
        : [in] "r"(pm_val)
    );
    return pm;
}
"#,
        )
        .unwrap();

        // `FOC_Step` finds both C definition and inline-asm `"bl FOC_Step"` call
        let foc_hits = find_references(root, root, "FOC_Step", &[]);
        assert_eq!(foc_hits.len(), 2, "{foc_hits:?}");
        assert!(foc_hits.iter().any(|h| h.line == 1 && h.definition && h.symbol_kind.as_deref() == Some("function")));
        assert!(foc_hits.iter().any(|h| h.line == 6 && !h.definition));

        // Even when clangd returns ONLY the C definition of `FOC_Step`, inline-asm call is appended!
        let clangd_only = vec![LspDefinitionInfo {
            file_path: c_path.to_string_lossy().into_owned(),
            line: 1,
            col: 6,
        }];
        let merged = find_references(root, root, "FOC_Step", &clangd_only);
        assert_eq!(merged.len(), 2, "{merged:?}");
        assert!(merged.iter().any(|h| h.line == 6));

        // `[pm]` operand alias & `%[pm]` template placeholder must NEVER be reported as references to `pm`
        let pm_hits = find_references(root, root, "pm", &[]);
        let pm_lines: Vec<usize> = pm_hits.iter().map(|h| h.line).collect();
        assert_eq!(pm_lines, vec![3, 7, 10], "expected only C variable `pm`, got {pm_hits:?}");
    }

    #[test]
    fn finds_references_in_external_sibling_project_root() {
        let outer = tempfile::tempdir().unwrap();
        let ws = outer.path().join("docs");
        let firmware = outer.path().join("firmware");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&firmware).unwrap();
        fs::write(
            firmware.join("motor.c"),
            "void Motor_Run(void) {}\nvoid main_loop(void) { Motor_Run(); }\n",
        )
        .unwrap();

        let hits = find_references(&ws, &firmware, "Motor_Run", &[]);
        assert_eq!(hits.len(), 2, "external sibling projectRoot must yield references: {hits:?}");
        assert!(hits.iter().all(|h| h.rel_path == "firmware/motor.c"));
    }
}
