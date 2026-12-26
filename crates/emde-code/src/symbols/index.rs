use super::{
    asm_ld, extract_declarator_ident, for_each_symbol_name_and_kind, lang_for_path,
    node_line_range, node_text, symbol_kind_for_target,
};
use crate::cache::{
    CachedEnumFileIndex, CachedEnumerator, CachedFile, CachedFileIndex, CachedStructField,
    CachedSymbol,
};
use crate::{with_parser, SupportedLang};
use std::collections::HashMap;
use std::sync::Arc;
use tree_sitter::Node;

fn declarator_has_pointer(node: Node) -> bool {
    if node.kind() == "pointer_declarator" {
        return true;
    }
    let mut cur = node.walk();
    for ch in node.children(&mut cur) {
        if declarator_has_pointer(ch) {
            return true;
        }
    }
    false
}

fn find_declarator_alias_node<'a>(node: Node<'a>) -> Option<Node<'a>> {
    match node.kind() {
        "type_identifier" | "identifier" | "primitive_type" => Some(node),
        "pointer_declarator"
        | "function_declarator"
        | "array_declarator"
        | "parenthesized_declarator"
        | "attributed_declarator" => {
            if let Some(inner) = node.child_by_field_name("declarator") {
                return find_declarator_alias_node(inner);
            }
            let mut cur = node.walk();
            for ch in node.children(&mut cur) {
                if let Some(found) = find_declarator_alias_node(ch) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn collect_comment_ranges(node: Node, out: &mut Vec<(usize, usize)>) {
    if node.kind() == "comment" {
        out.push((node.start_byte(), node.end_byte()));
        return;
    }
    let mut cur = node.walk();
    for ch in node.children(&mut cur) {
        collect_comment_ranges(ch, out);
    }
}

fn slice_excluding_ranges(source: &str, start: usize, end: usize, skip: &[(usize, usize)]) -> String {
    if start >= end || end > source.len() {
        return String::new();
    }
    let mut out = String::with_capacity(end - start);
    let mut cursor = start;
    for &(s, e) in skip {
        if e <= cursor || s >= end {
            continue;
        }
        let clamp_s = s.max(cursor);
        let clamp_e = e.min(end);
        if clamp_s > cursor {
            out.push_str(&source[cursor..clamp_s]);
        }
        let left_word = out
            .as_bytes()
            .last()
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_');
        let right_word = source
            .as_bytes()
            .get(clamp_e)
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_');
        if left_word && right_word {
            out.push(' ');
        }
        cursor = clamp_e;
    }
    if cursor < end {
        out.push_str(&source[cursor..end]);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// AST-exact extraction of pointer / function-pointer typedefs from a Tree-sitter `type_definition`.
/// Comments (`/* a * b */`) are AST `comment` nodes and NEVER cause false positives.
fn extract_hidden_pointer_typedefs_from_node(
    node: Node,
    source: &str,
    bytes: &[u8],
    out: &mut HashMap<String, String>,
) {
    if node.kind() != "type_definition" {
        return;
    }
    let mut cur = node.walk();
    let decls: Vec<Node> = node
        .children_by_field_name("declarator", &mut cur)
        .collect();
    if decls.is_empty() {
        return;
    }

    let first_decl_start = decls[0].start_byte();
    let mut skip_ranges = Vec::new();
    collect_comment_ranges(node, &mut skip_ranges);
    skip_ranges.sort_by_key(|r| r.0);

    // Build clean type prefix (between `typedef` and the first declarator), compacting inline struct/union bodies
    let prefix = if let Some(ty) = node.child_by_field_name("type") {
        let mut type_skip = skip_ranges.clone();
        if matches!(
            ty.kind(),
            "struct_specifier" | "union_specifier" | "enum_specifier"
        ) {
            if let Some(body) = ty.child_by_field_name("body") {
                if ty.child_by_field_name("name").is_some() {
                    type_skip.push((body.start_byte(), body.end_byte()));
                    type_skip.sort_by_key(|r| r.0);
                }
            }
        }
        let raw_prefix = slice_excluding_ranges(source, node.start_byte(), first_decl_start, &type_skip);
        raw_prefix
            .strip_prefix("typedef")
            .unwrap_or(&raw_prefix)
            .trim()
            .to_string()
    } else {
        let raw_prefix = slice_excluding_ranges(source, node.start_byte(), first_decl_start, &skip_ranges);
        raw_prefix
            .strip_prefix("typedef")
            .unwrap_or(&raw_prefix)
            .trim()
            .to_string()
    };

    if prefix.is_empty() {
        return;
    }

    for decl in decls {
        if !declarator_has_pointer(decl) {
            continue;
        }
        let Some(alias_node) = find_declarator_alias_node(decl) else {
            continue;
        };
        let alias = node_text(alias_node, bytes).trim();
        if alias.is_empty() {
            continue;
        }
        let mut decl_skip = skip_ranges.clone();
        decl_skip.push((alias_node.start_byte(), alias_node.end_byte()));
        decl_skip.sort_by_key(|r| r.0);
        let decl_tail = slice_excluding_ranges(source, decl.start_byte(), decl.end_byte(), &decl_skip);
        let underlying = format!("{prefix} {decl_tail}")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if underlying.contains('*') {
            out.entry(alias.to_string()).or_insert(underlying);
        }
    }
}

/// AST-exact hidden pointer typedef extraction for standalone snippets (`current_code` / `peer_code`).
pub(super) fn extract_hidden_pointer_typedefs_from_str(source: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if !source.contains("typedef") || !source.contains('*') {
        return out;
    }
    let Some(tree) = with_parser(SupportedLang::C, |p| p.parse(source, None)).flatten() else {
        return out;
    };
    let bytes = source.as_bytes();

    #[allow(clippy::too_many_arguments)]
    fn walk(node: Node, source: &str, bytes: &[u8], out: &mut HashMap<String, String>) {
        if node.kind() == "type_definition" {
            extract_hidden_pointer_typedefs_from_node(node, source, bytes, out);
            return;
        }
        let mut cur = node.walk();
        for ch in node.children(&mut cur) {
            walk(ch, source, bytes, out);
        }
    }

    walk(tree.root_node(), source, bytes, &mut out);
    out
}

fn build_file_ast_index(file: &CachedFile) -> CachedFileIndex {
    let lang_str = lang_for_path(&file.path);
    if lang_str == "asm" {
        let direct_top_symbols = asm_ld::extract_asm_symbols(file.content.as_str());
        let mut all_def_symbols = HashMap::with_capacity(direct_top_symbols.len());
        for sym in &direct_top_symbols {
            all_def_symbols.entry(sym.name.clone()).or_insert_with(|| sym.clone());
        }
        return CachedFileIndex {
            all_def_symbols,
            direct_top_symbols,
            ..Default::default()
        };
    }
    if lang_str == "ld" {
        let direct_top_symbols = asm_ld::extract_linker_symbols(file.content.as_str());
        let mut all_def_symbols = HashMap::with_capacity(direct_top_symbols.len());
        for sym in &direct_top_symbols {
            all_def_symbols.entry(sym.name.clone()).or_insert_with(|| sym.clone());
        }
        return CachedFileIndex {
            all_def_symbols,
            direct_top_symbols,
            ..Default::default()
        };
    }

    let Some(lang) = SupportedLang::from_alias(lang_str) else {
        return CachedFileIndex::default();
    };
    let Some(tree) = with_parser(lang, |p| p.parse(file.content.as_str(), None)).flatten() else {
        return CachedFileIndex::default();
    };

    let content = file.content.as_str();
    let bytes = content.as_bytes();
    let lines: Vec<&str> = content.lines().collect();
    let mut index = CachedFileIndex::default();
    let is_c_family = matches!(lang, SupportedLang::C | SupportedLang::Cpp);
    let check_struct = file.has_struct_or_union;
    let check_enum = file.has_enum;
    let check_typedef = file.has_typedef && content.contains('*');

    #[allow(clippy::too_many_arguments)]
    fn walk(
        node: Node,
        at_top_level: bool,
        content: &str,
        bytes: &[u8],
        lines: &[&str],
        check_struct: bool,
        check_enum: bool,
        check_typedef: bool,
        out: &mut CachedFileIndex,
    ) {
        // 1. Direct top-level symbols (descending transparently into #ifdef / extern "C" / namespaces)
        let child_top_level = at_top_level
            && matches!(
                node.kind(),
                "translation_unit"
                    | "preproc_ifdef"
                    | "preproc_if"
                    | "preproc_else"
                    | "preproc_elif"
                    | "linkage_specification"
                    | "namespace_definition"
                    | "declaration_list"
            );

        if at_top_level && !child_top_level {
            for_each_symbol_name_and_kind(node, bytes, |name, kind| {
                let line = node.start_position().row + 1;
                let sig = lines
                    .get(line.saturating_sub(1))
                    .copied()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                out.direct_top_symbols.push(CachedSymbol {
                    name: name.to_string(),
                    kind,
                    start_line: line,
                    end_line: line,
                    signature: sig,
                });
            });
        }

        // 2. All definition symbols
        for_each_symbol_name_and_kind(node, bytes, |name, direct_kind| {
            if !out.all_def_symbols.contains_key(name) {
                let target_node =
                    if node.kind() == "struct_specifier" || node.kind() == "enum_specifier" {
                        if let Some(parent) = node.parent() {
                            if parent.kind() == "type_definition" {
                                parent
                            } else {
                                node
                            }
                        } else {
                            node
                        }
                    } else {
                        node
                    };
                let kind = symbol_kind_for_target(target_node, bytes, name).unwrap_or(direct_kind);
                let (start_line, end_line) = node_line_range(target_node);
                let signature = lines
                    .get(start_line.saturating_sub(1))
                    .copied()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                out.all_def_symbols.insert(
                    name.to_string(),
                    CachedSymbol {
                        name: name.to_string(),
                        kind,
                        start_line,
                        end_line,
                        signature,
                    },
                );
            }
        });
        if matches!(node.kind(), "class_definition" | "function_definition") {
            if let Some(name_node) = node.child_by_field_name("name") {
                let name = node_text(name_node, bytes);
                if !name.is_empty() && !out.all_def_symbols.contains_key(name) {
                    let (start_line, end_line) = node_line_range(node);
                    let signature = lines
                        .get(start_line.saturating_sub(1))
                        .copied()
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    out.all_def_symbols.insert(
                        name.to_string(),
                        CachedSymbol {
                            name: name.to_string(),
                            kind: "symbol",
                            start_line,
                            end_line,
                            signature,
                        },
                    );
                }
            }
        }

        // 3. Struct/union fields
        if check_struct && (node.kind() == "struct_specifier" || node.kind() == "union_specifier") {
            if let Some(body) = node.child_by_field_name("body") {
                let struct_name = node
                    .parent()
                    .filter(|p| p.kind() == "type_definition")
                    .and_then(|p| p.child_by_field_name("declarator"))
                    .and_then(|d| extract_declarator_ident(d, bytes))
                    .or_else(|| node.child_by_field_name("name").map(|n| node_text(n, bytes)))
                    .unwrap_or("struct")
                    .to_string();

                let mut cur = body.walk();
                for child in body.children(&mut cur) {
                    if child.kind() == "field_declaration" {
                        let ln = child.start_position().row + 1;
                        let sig = node_text(child, bytes).trim().to_string();
                        let mut fc = child.walk();
                        for part in child.children(&mut fc) {
                            if let Some(field_name) = extract_declarator_ident(part, bytes) {
                                if !field_name.is_empty() {
                                    out.struct_fields.push(CachedStructField {
                                        struct_name: struct_name.clone(),
                                        field_name: field_name.to_string(),
                                        line_no: ln,
                                        signature: sig.clone(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        // 4. Enumerator groups
        if check_enum && node.kind() == "enum_specifier" {
            if let Some(body) = node.child_by_field_name("body") {
                let mut group = Vec::new();
                let mut cur = body.walk();
                for ch in body.children(&mut cur) {
                    if ch.kind() == "enumerator" {
                        if let Some(name_node) = ch.child_by_field_name("name") {
                            if let Ok(name) = name_node.utf8_text(bytes) {
                                let raw_expr = ch
                                    .child_by_field_name("value")
                                    .and_then(|v| v.utf8_text(bytes).ok())
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty());
                                out.enums.names.insert(name.to_string());
                                group.push(CachedEnumerator {
                                    name: name.to_string(),
                                    raw_expr,
                                    line_no: ch.start_position().row + 1,
                                });
                            }
                        }
                    }
                }
                if !group.is_empty() {
                    out.enums.groups.push(group);
                }
            }
        }

        // 5. AST-based hidden pointer / function-pointer typedefs
        if check_typedef && node.kind() == "type_definition" {
            extract_hidden_pointer_typedefs_from_node(node, content, bytes, &mut out.hidden_typedefs);
        }

        let mut cur = node.walk();
        for ch in node.children(&mut cur) {
            walk(
                ch,
                child_top_level,
                content,
                bytes,
                lines,
                check_struct,
                check_enum,
                check_typedef,
                out,
            );
        }
    }

    walk(
        tree.root_node(),
        true,
        content,
        bytes,
        &lines,
        check_struct,
        check_enum,
        check_typedef,
        &mut index,
    );

    if is_c_family {
        for sym in asm_ld::extract_keil_asm_functions(content) {
            index.all_def_symbols.entry(sym.name.clone()).or_insert_with(|| sym.clone());
            if !index.direct_top_symbols.iter().any(|existing| existing.name == sym.name) {
                index.direct_top_symbols.push(sym);
            }
        }
    }

    index
}

pub(crate) fn cached_file_index(file: &CachedFile) -> &Arc<CachedFileIndex> {
    file.ast_index
        .get_or_init(|| Arc::new(build_file_ast_index(file)))
}

pub(crate) fn cached_enums_index(file: &CachedFile) -> &CachedEnumFileIndex {
    &cached_file_index(file).enums
}

pub(super) fn cached_all_def_symbols(file: &CachedFile) -> &HashMap<String, CachedSymbol> {
    &cached_file_index(file).all_def_symbols
}

pub(super) fn cached_direct_top_symbols(file: &CachedFile) -> &[CachedSymbol] {
    &cached_file_index(file).direct_top_symbols
}

pub(super) fn cached_struct_fields(file: &CachedFile) -> &[CachedStructField] {
    &cached_file_index(file).struct_fields
}
