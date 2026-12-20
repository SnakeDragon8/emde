mod asm_ld;
mod ast_scope;
mod peek;
#[cfg(test)]
mod tests;

pub use asm_ld::{
    eval_asm_constant_info, eval_linker_symbol_info, is_asm_lang, is_asm_local_label, is_asm_path,
    is_linker_lang, is_linker_path,
};
pub use ast_scope::enrich_definition_span;
pub use peek::build_symbol_peek_info;

use ast_scope::inspect_cursor_ast_context;
use crate::cache::{
    cached_source_files, get_or_load_file, scan_header_files_in_dir, scan_project_files,
    CachedFile, CachedStructField, CachedSymbol,
};
#[cfg(test)]
use crate::make_parser;
use crate::{with_parser, SupportedLang};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tree_sitter::Node;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextLine {
    pub line_no: usize,
    pub text: String,
    pub highlight: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocation {
    pub name: String,
    pub kind: String, // "function" | "struct" | "enum" | "macro" | "typedef" | "variable" | "label"
    pub file_path: String,
    pub rel_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
    pub context_lines: Vec<ContextLine>,
    pub source_engine: String, // "clangd" | "tree-sitter"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolSummary {
    pub name: String,
    pub kind: String,
    pub rel_path: String,
    pub line: usize,
    pub signature: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolPeekInfo {
    /// Micro-dot semantic kind: "param" | "local" | "global" | "field" | "struct" | "union" | "enum" | "fn" | "macro" | "typedef" | "number"
    pub kind: String,
    /// Primary syntax-highlighted C declaration / signature
    pub signature: String,
    /// Quiet top-left C-native scope label (e.g. `FOC_StepCurrentLoop(…)`, `FOC_StepCurrentLoop { }`, `MotorState_t`, `foc_core.c`, `#define`, `enum FocMode_t`)
    pub scope_label: Option<String>,
    /// Quiet top-right non-obvious embedded meta (e.g. `+0x0C`, `+0x04 [2:0]`, `32 B · 3 B pad`, `bit[13] · 0x2000`, `uninit`, `global`)
    pub meta_right: Option<String>,
    /// Styling tone for `meta_right`: "muted" | "accent" | "warn"
    pub meta_tone: Option<String>,
    /// Optional desugared underlying type (ONLY when typedef hides a pointer / function pointer, e.g. `MotorState_t *`)
    pub sub_type: Option<String>,
    /// Optional single-line native doc/unit comment extracted from the declaration site
    pub doc_comment: Option<String>,
    /// Optional evaluated integer value for numeric macros / enum constants
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub numeric_value: Option<i64>,
    /// Optional raw macro/enum body used to preserve literal padding/width (e.g. `0x0000200CU`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub numeric_raw: Option<String>,
}

/// Compute exact inclusive 1-based `(start_line, end_line)` for a Tree-sitter node.
/// Tree-sitter's `preproc_def` / `preproc_function_def` nodes include the terminating `\n`,
/// placing `end_position()` at `(row + 1, col 0)` — step back by 1 row so single-line `#define`
/// NEVER bleeds onto the next line!
pub(super) fn node_line_range(node: Node) -> (usize, usize) {
    let start = node.start_position();
    let end = node.end_position();
    let start_line = start.row + 1;
    let end_line = if end.column == 0 && end.row > start.row {
        end.row
    } else {
        end.row + 1
    };
    (start_line, end_line.max(start_line))
}

/// Extract exact 1-based `(start_line, end_line, snippet)` for a symbol in `source` using Tree-sitter.
/// Used by `<!-- emde:src="..." symbol="UART_Init" -->` drift detection & syncing.
pub fn extract_symbol_source(
    language: &str,
    source: &str,
    symbol_name: &str,
) -> Option<(usize, usize, String)> {
    let lines: Vec<&str> = source.lines().collect();
    if asm_ld::is_asm_lang(language) {
        let sym = asm_ld::extract_asm_symbols(source)
            .into_iter()
            .find(|s| s.name == symbol_name)?;
        if sym.start_line == 0 || sym.start_line > lines.len() {
            return None;
        }
        let slice_end = sym.end_line.min(lines.len()).max(sym.start_line);
        let snippet = lines[sym.start_line - 1..slice_end].join("\n");
        return Some((sym.start_line, slice_end, snippet));
    }
    if asm_ld::is_linker_lang(language) {
        let sym = asm_ld::extract_linker_symbols(source)
            .into_iter()
            .find(|s| s.name == symbol_name)?;
        if sym.start_line == 0 || sym.start_line > lines.len() {
            return None;
        }
        let slice_end = sym.end_line.min(lines.len()).max(sym.start_line);
        let snippet = lines[sym.start_line - 1..slice_end].join("\n");
        return Some((sym.start_line, slice_end, snippet));
    }

    let lang = SupportedLang::from_alias(language).unwrap_or(SupportedLang::C);
    let tree = with_parser(lang, |parser| parser.parse(source, None)).flatten()?;
    let bytes = source.as_bytes();

    if let Some(node) = find_symbol_node(tree.root_node(), bytes, symbol_name) {
        let (start_line, end_line) = node_line_range(node);
        if start_line == 0 || start_line > lines.len() {
            return None;
        }
        let slice_end = end_line.min(lines.len());
        let snippet = lines[start_line - 1..slice_end].join("\n");
        return Some((start_line, slice_end, snippet));
    }

    if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        if let Some(sym) = asm_ld::extract_keil_asm_functions(source)
            .into_iter()
            .find(|s| s.name == symbol_name)
        {
            if sym.start_line > 0 && sym.start_line <= lines.len() {
                let slice_end = sym.end_line.min(lines.len()).max(sym.start_line);
                let snippet = lines[sym.start_line - 1..slice_end].join("\n");
                return Some((sym.start_line, slice_end, snippet));
            }
        }
    }

    None
}

pub(super) fn node_text<'a>(node: Node, source: &'a [u8]) -> &'a str {
    node.utf8_text(source).unwrap_or("")
}

pub(super) fn extract_declarator_ident<'a>(node: Node<'a>, source: &'a [u8]) -> Option<&'a str> {
    match node.kind() {
        "identifier" | "type_identifier" | "field_identifier" | "primitive_type" => {
            Some(node_text(node, source))
        }
        "function_declarator"
        | "pointer_declarator"
        | "array_declarator"
        | "parenthesized_declarator"
        | "init_declarator" => {
            if let Some(inner) = node.child_by_field_name("declarator") {
                return extract_declarator_ident(inner, source);
            }
            let mut cur = node.walk();
            for child in node.children(&mut cur) {
                if let Some(id) = extract_declarator_ident(child, source) {
                    return Some(id);
                }
            }
            None
        }
        _ => None,
    }
}

pub(super) fn symbol_name_and_kind<'a>(node: Node<'a>, source: &'a [u8]) -> Option<(&'a str, &'static str)> {
    match node.kind() {
        "function_definition" => {
            let decl = node.child_by_field_name("declarator")?;
            let name = extract_declarator_ident(decl, source)?;
            Some((name, "function"))
        }
        "type_definition" => {
            let decl = node.child_by_field_name("declarator")?;
            let name = extract_declarator_ident(decl, source)?;
            // Check whether underlying type is struct/union/enum
            let kind = node
                .child_by_field_name("type")
                .map(|t| match t.kind() {
                    "struct_specifier" => "struct",
                    "enum_specifier" => "enum",
                    "union_specifier" => "union",
                    _ => "typedef",
                })
                .unwrap_or("typedef");
            Some((name, kind))
        }
        "struct_specifier" => {
            // Only match top-level or named definitions with a body
            if node.child_by_field_name("body").is_none() {
                return None;
            }
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "struct"))
        }
        "enum_specifier" => {
            if node.child_by_field_name("body").is_none() {
                return None;
            }
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "enum"))
        }
        "enumerator" => {
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "enum_value"))
        }
        "preproc_def" | "preproc_function_def" => {
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "macro"))
        }
        "declaration" => {
            // Only index file-scope (translation_unit) global/static variable declarations here
            // so local stack declarations never masquerade as project-wide symbols.
            let is_top_level = node
                .parent()
                .map_or(false, |p| matches!(p.kind(), "translation_unit" | "preproc_if" | "preproc_ifdef" | "preproc_else"));
            if !is_top_level {
                return None;
            }
            let decl = node.child_by_field_name("declarator")?;
            // Skip forward function prototypes (`void foo(int);`); prefer actual definitions
            if decl.kind() == "function_declarator" {
                return None;
            }
            let name = extract_declarator_ident(decl, source)?;
            Some((name, "variable"))
        }
        "function_item" => {
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "function"))
        }
        "struct_item" => {
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "struct"))
        }
        "enum_item" => {
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "enum"))
        }
        "function_definition_py" => None,
        _ => None,
    }
}

fn find_symbol_node<'a>(node: Node<'a>, source: &'a [u8], target: &str) -> Option<Node<'a>> {
    if let Some((name, _)) = symbol_name_and_kind(node, source) {
        if name == target {
            // If struct_specifier is directly inside a type_definition, prefer the outer type_definition
            if node.kind() == "struct_specifier" || node.kind() == "enum_specifier" {
                if let Some(parent) = node.parent() {
                    if parent.kind() == "type_definition" {
                        return Some(parent);
                    }
                }
            }
            return Some(node);
        }
    }

    // Python `def name(...)` / `class Name:`
    if matches!(node.kind(), "class_definition" | "function_definition") {
        if let Some(name_node) = node.child_by_field_name("name") {
            if node_text(name_node, source) == target {
                return Some(node);
            }
        }
    }

    let mut cur = node.walk();
    for child in node.children(&mut cur) {
        if let Some(found) = find_symbol_node(child, source, target) {
            return Some(found);
        }
    }
    None
}

pub fn build_context_lines(
    source: &str,
    start_line: usize,
    end_line: usize,
    radius: usize,
) -> Vec<ContextLine> {
    let lines: Vec<&str> = source.lines().collect();
    if lines.is_empty() {
        return Vec::new();
    }
    // Load the entire file freely scrollable for typical firmware files (<= 2,000 lines);
    // for very large files, keep a generous ±radius window around the target definition.
    let (from, to) = if lines.len() <= 2000 {
        (1, lines.len())
    } else {
        (
            start_line.saturating_sub(radius).max(1),
            (end_line + radius).min(lines.len()),
        )
    };
    (from..=to)
        .map(|ln| ContextLine {
            line_no: ln,
            text: lines[ln - 1].to_string(),
            highlight: ln >= start_line && ln <= end_line,
        })
        .collect()
}

/// Find a struct/union member declaration inside any struct definition, returning
/// `(enclosing_struct_name, field_line_1based, field_signature)`.
fn find_struct_field_in_tree<'a>(
    node: Node<'a>,
    source: &'a [u8],
    field_target: &str,
    preferred_struct: Option<&str>,
) -> Option<(String, usize, String)> {
    let mut fallback: Option<(String, usize, String)> = None;

    fn visit<'a>(
        node: Node<'a>,
        source: &'a [u8],
        field_target: &str,
        preferred_struct: Option<&str>,
        best: &mut Option<(String, usize, String)>,
        exact: &mut Option<(String, usize, String)>,
    ) {
        if exact.is_some() {
            return;
        }
        if node.kind() == "struct_specifier" || node.kind() == "union_specifier" {
            if let Some(body) = node.child_by_field_name("body") {
                let struct_name = node
                    .parent()
                    .filter(|p| p.kind() == "type_definition")
                    .and_then(|p| p.child_by_field_name("declarator"))
                    .and_then(|d| extract_declarator_ident(d, source))
                    .or_else(|| node.child_by_field_name("name").map(|n| node_text(n, source)))
                    .unwrap_or("struct")
                    .to_string();

                let mut cur = body.walk();
                for child in body.children(&mut cur) {
                    if child.kind() == "field_declaration" {
                        let mut matched = false;
                        let mut fc = child.walk();
                        for part in child.children(&mut fc) {
                            if extract_declarator_ident(part, source) == Some(field_target) {
                                matched = true;
                                break;
                            }
                        }
                        if matched {
                            let ln = child.start_position().row + 1;
                            let sig = node_text(child, source).trim().to_string();
                            let hit = (struct_name.clone(), ln, sig);
                            if preferred_struct.map_or(false, |ps| ps == struct_name) {
                                *exact = Some(hit);
                                return;
                            }
                            if best.is_none() {
                                *best = Some(hit);
                            }
                        }
                    }
                }
            }
        }
        let mut cur = node.walk();
        for child in node.children(&mut cur) {
            visit(child, source, field_target, preferred_struct, best, exact);
        }
    }

    let mut exact = None;
    visit(node, source, field_target, preferred_struct, &mut fallback, &mut exact);
    exact.or(fallback)
}

pub fn collect_source_files(root: &Path, max_files: usize) -> Vec<PathBuf> {
    cached_source_files(root, max_files)
}

fn extract_all_def_symbols(file: &CachedFile) -> HashMap<String, CachedSymbol> {
    let lang_str = lang_for_path(&file.path);
    if lang_str == "asm" {
        return asm_ld::extract_asm_symbols_map(file.content.as_str());
    }
    if lang_str == "ld" {
        return asm_ld::extract_linker_symbols_map(file.content.as_str());
    }
    let Some(lang) = SupportedLang::from_alias(lang_str) else {
        return HashMap::new();
    };
    let Some(tree) = with_parser(lang, |p| p.parse(file.content.as_str(), None)).flatten() else {
        return HashMap::new();
    };
    let content = file.content.as_str();
    let bytes = content.as_bytes();
    let lines: Vec<&str> = content.lines().collect();
    let mut map: HashMap<String, CachedSymbol> = HashMap::new();

    fn walk(
        node: Node,
        bytes: &[u8],
        lines: &[&str],
        out: &mut HashMap<String, CachedSymbol>,
    ) {
        if let Some((name, _)) = symbol_name_and_kind(node, bytes) {
            if !out.contains_key(name) {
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
                let (_, kind) = symbol_name_and_kind(target_node, bytes).unwrap_or((name, "symbol"));
                let (start_line, end_line) = node_line_range(target_node);
                let signature = lines
                    .get(start_line.saturating_sub(1))
                    .copied()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                out.insert(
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
        }
        if matches!(node.kind(), "class_definition" | "function_definition") {
            if let Some(name_node) = node.child_by_field_name("name") {
                let name = node_text(name_node, bytes);
                if !name.is_empty() && !out.contains_key(name) {
                    let (start_line, end_line) = node_line_range(node);
                    let signature = lines
                        .get(start_line.saturating_sub(1))
                        .copied()
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    out.insert(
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
        let mut cur = node.walk();
        for ch in node.children(&mut cur) {
            walk(ch, bytes, lines, out);
        }
    }

    walk(tree.root_node(), bytes, &lines, &mut map);
    if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        for sym in asm_ld::extract_keil_asm_functions(content) {
            map.entry(sym.name.clone()).or_insert(sym);
        }
    }
    map
}

fn cached_all_def_symbols(file: &CachedFile) -> &Arc<HashMap<String, CachedSymbol>> {
    file.all_def_symbols
        .get_or_init(|| Arc::new(extract_all_def_symbols(file)))
}

fn extract_direct_top_symbols(file: &CachedFile) -> Vec<CachedSymbol> {
    let lang_str = lang_for_path(&file.path);
    if lang_str == "asm" {
        return asm_ld::extract_asm_symbols(file.content.as_str());
    }
    if lang_str == "ld" {
        return asm_ld::extract_linker_symbols(file.content.as_str());
    }
    let Some(lang) = SupportedLang::from_alias(lang_str) else {
        return Vec::new();
    };
    let Some(tree) = with_parser(lang, |p| p.parse(file.content.as_str(), None)).flatten() else {
        return Vec::new();
    };
    let content = file.content.as_str();
    let bytes = content.as_bytes();
    let lines: Vec<&str> = content.lines().collect();
    let mut out = Vec::new();
    let mut cur = tree.root_node().walk();
    for child in tree.root_node().children(&mut cur) {
        if let Some((name, kind)) = symbol_name_and_kind(child, bytes) {
            let line = child.start_position().row + 1;
            let sig = lines
                .get(line.saturating_sub(1))
                .copied()
                .unwrap_or("")
                .trim()
                .to_string();
            out.push(CachedSymbol {
                name: name.to_string(),
                kind,
                start_line: line,
                end_line: line,
                signature: sig,
            });
        }
    }
    if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        for sym in asm_ld::extract_keil_asm_functions(content) {
            if !out.iter().any(|existing| existing.name == sym.name) {
                out.push(sym);
            }
        }
    }
    out
}

fn cached_direct_top_symbols(file: &CachedFile) -> &Arc<Vec<CachedSymbol>> {
    file.direct_top_symbols
        .get_or_init(|| Arc::new(extract_direct_top_symbols(file)))
}

fn extract_struct_fields_for_file(file: &CachedFile) -> Vec<CachedStructField> {
    if !file.has_struct_or_union {
        return Vec::new();
    }
    let lang_str = lang_for_path(&file.path);
    let Some(lang) = SupportedLang::from_alias(lang_str) else {
        return Vec::new();
    };
    let Some(tree) = with_parser(lang, |p| p.parse(file.content.as_str(), None)).flatten() else {
        return Vec::new();
    };
    let bytes = file.content.as_bytes();
    let mut out = Vec::new();

    fn visit(node: Node, source: &[u8], out: &mut Vec<CachedStructField>) {
        if node.kind() == "struct_specifier" || node.kind() == "union_specifier" {
            if let Some(body) = node.child_by_field_name("body") {
                let struct_name = node
                    .parent()
                    .filter(|p| p.kind() == "type_definition")
                    .and_then(|p| p.child_by_field_name("declarator"))
                    .and_then(|d| extract_declarator_ident(d, source))
                    .or_else(|| node.child_by_field_name("name").map(|n| node_text(n, source)))
                    .unwrap_or("struct")
                    .to_string();

                let mut cur = body.walk();
                for child in body.children(&mut cur) {
                    if child.kind() == "field_declaration" {
                        let ln = child.start_position().row + 1;
                        let sig = node_text(child, source).trim().to_string();
                        let mut fc = child.walk();
                        for part in child.children(&mut fc) {
                            if let Some(field_name) = extract_declarator_ident(part, source) {
                                if !field_name.is_empty() {
                                    out.push(CachedStructField {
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
        let mut cur = node.walk();
        for child in node.children(&mut cur) {
            visit(child, source, out);
        }
    }

    visit(tree.root_node(), bytes, &mut out);
    out
}

fn cached_struct_fields(file: &CachedFile) -> &Arc<Vec<CachedStructField>> {
    file.struct_fields
        .get_or_init(|| Arc::new(extract_struct_fields_for_file(file)))
}

pub(super) fn lang_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx") => "cpp",
        Some("rs") => "rust",
        Some("s" | "asm" | "a51") => "asm",
        Some("ld" | "lds" | "icf" | "sct") => "ld",
        _ => "c",
    }
}

/// Format a canonicalized / absolute file path into a clean display `rel_path`:
/// - Internal bare-metal shims under `.emde/cache/sysinc/` -> `sysinc/<subpath>`
/// - Real workspace/project source files -> workspace-relative path (no leading `./`)
/// - External toolchain headers inside `system_include_dirs` -> `toolchain/<subpath>`
pub fn format_symbol_rel_path(
    workspace_root: &Path,
    project_root: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
) -> String {
    let clean_file = strip_verbatim_prefix(file_path);
    let file_norm = clean_file.to_string_lossy().replace('\\', "/");

    // 1. Friendly display for EMDE's bare-metal sysinc shims (`.emde/cache/sysinc/stdint.h` -> `sysinc/stdint.h`)
    let ws_sysinc = strip_verbatim_prefix(&workspace_root.join(".emde").join("cache").join("sysinc"));
    if let Ok(sub) = clean_file.strip_prefix(&ws_sysinc) {
        return format!("sysinc/{}", sub.to_string_lossy().replace('\\', "/").trim_start_matches('/'));
    }
    if let Some((_, tail)) = file_norm.split_once("/.emde/cache/sysinc/") {
        if !tail.is_empty() {
            return format!("sysinc/{}", tail.trim_start_matches('/'));
        }
    }

    // 2. Normal workspace / project relative path
    let clean_ws = strip_verbatim_prefix(workspace_root);
    if let Ok(sub) = clean_file.strip_prefix(&clean_ws) {
        return sub
            .to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches("./")
            .to_string();
    }
    if let Some(proj) = project_root {
        let clean_proj = strip_verbatim_prefix(proj);
        if let Ok(sub) = clean_file.strip_prefix(&clean_proj) {
            return sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
        }
    }

    // 3. External configured toolchain / system include directory -> `toolchain/<subpath>`
    for sys_dir in system_include_dirs {
        let sd = strip_verbatim_prefix(Path::new(sys_dir));
        let sd_canon = fs::canonicalize(&sd)
            .map(|p| strip_verbatim_prefix(&p))
            .unwrap_or(sd);
        if let Ok(sub) = clean_file.strip_prefix(&sd_canon) {
            let sub_str = sub.to_string_lossy().replace('\\', "/");
            let prefix = if sd_canon
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("sysinc"))
            {
                "sysinc"
            } else {
                "toolchain"
            };
            return format!("{prefix}/{}", sub_str.trim_start_matches('/'));
        }
    }

    file_norm.trim_start_matches("./").to_string()
}

fn has_parent_dir_component(p: &Path) -> bool {
    p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

/// Resolve a display `rel_path` (workspace file, `sysinc/<h>`, or `toolchain/<h>`) back to a
/// real file path on disk within allowed workspace/toolchain roots.
pub fn resolve_code_anchor_path(
    workspace_root: &Path,
    system_include_dirs: &[String],
    rel_path: &str,
) -> Option<PathBuf> {
    let norm = rel_path.trim().replace('\\', "/");
    if norm.is_empty() {
        return None;
    }
    if let Some(sub) = norm.strip_prefix("sysinc/") {
        let sub_path = Path::new(sub);
        if has_parent_dir_component(sub_path) {
            return None;
        }
        let cand = workspace_root
            .join(".emde")
            .join("cache")
            .join("sysinc")
            .join(sub_path);
        if cand.is_file() {
            return Some(cand);
        }
        return None;
    }
    if let Some(sub) = norm.strip_prefix("toolchain/") {
        let sub_path = Path::new(sub);
        if has_parent_dir_component(sub_path) {
            return None;
        }
        for sys_dir in system_include_dirs {
            let cand = Path::new(sys_dir).join(sub_path);
            if cand.is_file() {
                return Some(cand);
            }
        }
        return None;
    }
    let rel_p = Path::new(&norm);
    if rel_p.is_absolute() || has_parent_dir_component(rel_p) {
        return None;
    }
    let cand = workspace_root.join(rel_p);
    if cand.is_file() {
        Some(cand)
    } else {
        None
    }
}

/// Search `project_root` and optional inline snippet for a symbol definition with full AST lexical scope awareness.
pub fn find_symbol_in_project(
    workspace_root: &Path,
    project_root: Option<&Path>,
    symbol_name: &str,
    current_code: Option<&str>,
    current_lang: &str,
) -> Option<SymbolLocation> {
    find_symbol_in_project_with_dirs(
        workspace_root,
        project_root,
        symbol_name,
        current_code,
        current_lang,
        None,
        None,
        None,
        None,
        &[],
        &[],
    )
}

/// Position-aware AST symbol lookup (backwards-compatible wrapper with empty extra include dirs).
#[allow(clippy::too_many_arguments)]
pub fn find_symbol_in_project_at(
    workspace_root: &Path,
    project_root: Option<&Path>,
    symbol_name: &str,
    current_code: Option<&str>,
    current_lang: &str,
    cursor_line: Option<usize>,
    cursor_col: Option<usize>,
    anchor_rel_path: Option<&str>,
    anchor_start_line: Option<usize>,
) -> Option<SymbolLocation> {
    find_symbol_in_project_with_dirs(
        workspace_root,
        project_root,
        symbol_name,
        current_code,
        current_lang,
        cursor_line,
        cursor_col,
        anchor_rel_path,
        anchor_start_line,
        &[],
        &[],
    )
}

/// Full Route B position-aware AST + Linker-level + Include/System-Include symbol lookup:
/// 1. File-local GAS `.L*` labels (strictly scoped to current ASM file/snippet).
/// 2. Lexical-scope C/C++ local stack variables & parameters.
/// 3. Explicit C/C++ struct/union member accesses (`a->b` / `a.b`).
/// 4. Project-wide symbols (`.c`/`.h`/`.S`/`.ld`: functions, structs, enums, macros, typedefs, globals, ASM labels, LD symbols).
/// 5. Top-level symbols declared inside the current snippet itself.
/// 6. Configured `include_dirs` (`-I`) and `system_include_dirs` (`-isystem` / real toolchain / sysinc).
#[allow(clippy::too_many_arguments)]
pub fn find_symbol_in_project_with_dirs(
    workspace_root: &Path,
    project_root: Option<&Path>,
    symbol_name: &str,
    current_code: Option<&str>,
    current_lang: &str,
    cursor_line: Option<usize>,
    cursor_col: Option<usize>,
    anchor_rel_path: Option<&str>,
    anchor_start_line: Option<usize>,
    include_dirs: &[String],
    system_include_dirs: &[String],
) -> Option<SymbolLocation> {
    let search_root = project_root.unwrap_or(workspace_root);

    // === File-Local GAS Label Fast Path (`.Lenter_main`, `.Lbss_loop`) ===
    // Strictly scoped to the current file / current snippet (never resolves across unrelated files).
    if asm_ld::is_asm_lang(current_lang) && asm_ld::is_asm_local_label(symbol_name) {
        if let Some(rel) = anchor_rel_path {
            let abs_path = workspace_root.join(rel);
            let full_src = current_code
                .filter(|c| c.contains(symbol_name) && anchor_start_line.unwrap_or(1) == 1)
                .map(|c| c.to_string())
                .or_else(|| {
                    get_or_load_file(&abs_path)
                        .map(|f| f.content.as_str().to_string())
                        .or_else(|| fs::read_to_string(&abs_path).ok())
                });
            if let Some(src) = full_src {
                if let Some(hit) = asm_ld::find_asm_local_label(&src, symbol_name) {
                    let norm_rel = rel.replace('\\', "/").trim_start_matches("./").to_string();
                    return Some(SymbolLocation {
                        name: hit.name,
                        kind: hit.kind.to_string(),
                        file_path: abs_path.to_string_lossy().replace('\\', "/"),
                        rel_path: norm_rel,
                        start_line: hit.start_line,
                        end_line: hit.end_line,
                        signature: hit.signature,
                        context_lines: build_context_lines(&src, hit.start_line, hit.end_line, 500),
                        source_engine: "tree-sitter".to_string(),
                        language: Some("asm".to_string()),
                    });
                }
            }
        }
        if let Some(code) = current_code {
            if let Some(hit) = asm_ld::find_asm_local_label(code, symbol_name) {
                return Some(SymbolLocation {
                    name: hit.name,
                    kind: hit.kind.to_string(),
                    file_path: "<current-snippet>".to_string(),
                    rel_path: "当前代码块".to_string(),
                    start_line: hit.start_line,
                    end_line: hit.end_line,
                    signature: hit.signature,
                    context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                    source_engine: "tree-sitter".to_string(),
                    language: Some(current_lang.to_string()),
                });
            }
        }
        return None;
    }

    let is_c_or_cpp = matches!(
        SupportedLang::from_alias(current_lang),
        Some(SupportedLang::C | SupportedLang::Cpp)
    );
    let ast_ctx = if is_c_or_cpp {
        current_code.and_then(|c| {
            inspect_cursor_ast_context(c, current_lang, symbol_name, cursor_line, cursor_col)
        })
    } else {
        None
    };

    // === Priority 2 Fast Path: Lexical-Scope Local Stack Variable / Function Parameter ===
    // Check before touching project directories when cursor is NOT a struct field access.
    if let Some(ref ctx) = ast_ctx {
        if !ctx.is_field_access {
            if let Some(ref local) = ctx.local_decl {
                if let Some(rel) = anchor_rel_path {
                    let abs_path = workspace_root.join(rel);
                    if let Some(full_src) = get_or_load_file(&abs_path)
                        .map(|f| Arc::clone(&f.content))
                        .or_else(|| fs::read_to_string(&abs_path).ok().map(Arc::new))
                    {
                        let abs_line =
                            anchor_start_line.unwrap_or(1).saturating_sub(1) + local.line_1based;
                        let clamped_line = abs_line.max(1).min(full_src.lines().count().max(1));
                        let sig = full_src
                            .lines()
                            .nth(clamped_line.saturating_sub(1))
                            .unwrap_or(&local.signature)
                            .trim()
                            .to_string();
                        return Some(SymbolLocation {
                            name: local.name.clone(),
                            kind: local.kind.to_string(),
                            file_path: abs_path.to_string_lossy().replace('\\', "/"),
                            rel_path: rel.replace('\\', "/").trim_start_matches("./").to_string(),
                            start_line: clamped_line,
                            end_line: clamped_line,
                            signature: sig,
                            context_lines: build_context_lines(
                                &full_src,
                                clamped_line,
                                clamped_line,
                                500,
                            ),
                            source_engine: "tree-sitter".to_string(),
                            language: None,
                        });
                    }
                }
                if let Some(code) = current_code {
                    return Some(SymbolLocation {
                        name: local.name.clone(),
                        kind: local.kind.to_string(),
                        file_path: "<current-snippet>".to_string(),
                        rel_path: "当前代码块".to_string(),
                        start_line: local.line_1based,
                        end_line: local.line_1based,
                        signature: local.signature.clone(),
                        context_lines: build_context_lines(
                            code,
                            local.line_1based,
                            local.line_1based,
                            500,
                        ),
                        source_engine: "tree-sitter".to_string(),
                        language: Some(current_lang.to_string()),
                    });
                }
            }
        }
    }

    let scanned = scan_project_files(search_root, usize::MAX);
    let files = &scanned.impl_first_files;

    // === Priority 1: Explicit Struct/Union Member Access (`motor->vbus_mv`, `cfg->baudrate`) ===
    if let Some(ref ctx) = ast_ctx {
        if ctx.is_field_access {
            if let Some(hit) = lookup_struct_field(
                workspace_root,
                search_root,
                files,
                symbol_name,
                ctx.receiver_struct_type.as_deref(),
                current_code,
                current_lang,
            ) {
                return Some(hit);
            }
        }
    }

    // === Priority 3: Top-level Project Symbols (functions, structs, enums, macros, typedefs, globals, ASM labels, LD symbols) ===
    // Pure `extern` forward declarations (without initializer) defer to real definitions in `.c`, `.S`, or `.ld` files.
    let mut extern_fallback: Option<SymbolLocation> = None;
    for cf in files.iter() {
        if cf.all_def_symbols.get().is_none() && !cf.content.contains(symbol_name) {
            continue;
        }
        let syms = cached_all_def_symbols(cf);
        if let Some(hit) = syms.get(symbol_name) {
            let file = &cf.path;
            let rel = file
                .strip_prefix(workspace_root)
                .or_else(|_| file.strip_prefix(search_root))
                .unwrap_or(file)
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();

            let loc = SymbolLocation {
                name: symbol_name.to_string(),
                kind: hit.kind.to_string(),
                file_path: file.to_string_lossy().replace('\\', "/"),
                rel_path: rel,
                start_line: hit.start_line,
                end_line: hit.end_line,
                signature: hit.signature.clone(),
                context_lines: build_context_lines(&cf.content, hit.start_line, hit.end_line, 500),
                source_engine: "tree-sitter".to_string(),
                language: None,
            };
            let is_extern_decl = hit.kind == "variable"
                && hit.signature.trim_start().starts_with("extern ")
                && !hit.signature.contains('=');
            if is_extern_decl {
                if extern_fallback.is_none() {
                    extern_fallback = Some(loc);
                }
                continue;
            }
            return Some(loc);
        }
    }
    if extern_fallback.is_some() {
        return extern_fallback;
    }

    // === Priority 4: Top-level symbol declared inside the current Markdown code block itself ===
    if let Some(code) = current_code {
        if code.contains(symbol_name) {
            if asm_ld::is_asm_lang(current_lang) {
                if let Some(hit) = asm_ld::extract_asm_symbols(code)
                    .into_iter()
                    .find(|s| s.name == symbol_name)
                {
                    return Some(SymbolLocation {
                        name: symbol_name.to_string(),
                        kind: hit.kind.to_string(),
                        file_path: "<current-snippet>".to_string(),
                        rel_path: "当前代码块".to_string(),
                        start_line: hit.start_line,
                        end_line: hit.end_line,
                        signature: hit.signature,
                        context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                        source_engine: "tree-sitter".to_string(),
                        language: Some(current_lang.to_string()),
                    });
                }
            } else if asm_ld::is_linker_lang(current_lang) {
                if let Some(hit) = asm_ld::extract_linker_symbols(code)
                    .into_iter()
                    .find(|s| s.name == symbol_name)
                {
                    return Some(SymbolLocation {
                        name: symbol_name.to_string(),
                        kind: hit.kind.to_string(),
                        file_path: "<current-snippet>".to_string(),
                        rel_path: "当前代码块".to_string(),
                        start_line: hit.start_line,
                        end_line: hit.end_line,
                        signature: hit.signature,
                        context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                        source_engine: "tree-sitter".to_string(),
                        language: Some(current_lang.to_string()),
                    });
                }
            } else {
                let lang = SupportedLang::from_alias(current_lang).unwrap_or(SupportedLang::C);
                if let Some(tree) = with_parser(lang, |p| p.parse(code, None)).flatten() {
                    if let Some(node) = find_symbol_node(tree.root_node(), code.as_bytes(), symbol_name) {
                        let (_, kind) = symbol_name_and_kind(node, code.as_bytes())
                            .unwrap_or((symbol_name, "symbol"));
                        let (start_line, end_line) = node_line_range(node);
                        let sig = code
                            .lines()
                            .nth(start_line.saturating_sub(1))
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        return Some(SymbolLocation {
                            name: symbol_name.to_string(),
                            kind: kind.to_string(),
                            file_path: "<current-snippet>".to_string(),
                            rel_path: "当前代码块".to_string(),
                            start_line,
                            end_line,
                            signature: sig,
                            context_lines: build_context_lines(code, start_line, end_line, 500),
                            source_engine: "tree-sitter".to_string(),
                            language: Some(current_lang.to_string()),
                        });
                    }
                }
                if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
                    if let Some(hit) = asm_ld::extract_keil_asm_functions(code)
                        .into_iter()
                        .find(|s| s.name == symbol_name)
                    {
                        return Some(SymbolLocation {
                            name: symbol_name.to_string(),
                            kind: hit.kind.to_string(),
                            file_path: "<current-snippet>".to_string(),
                            rel_path: "当前代码块".to_string(),
                            start_line: hit.start_line,
                            end_line: hit.end_line,
                            signature: hit.signature,
                            context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                            source_engine: "tree-sitter".to_string(),
                            language: Some(current_lang.to_string()),
                        });
                    }
                }
            }
        }
    }

    // === Priority 4.5: Configured Include & System Include Directories (`-I` then `-isystem`) ===
    // Unified Route B search across configured project include paths and toolchain/sysinc headers
    // (real cross-compiler headers take precedence over `.emde/cache/sysinc/` shims).
    if is_c_or_cpp && (!include_dirs.is_empty() || !system_include_dirs.is_empty()) {
        let mut seen_dirs = std::collections::HashSet::<PathBuf>::new();
        let search_dirs = include_dirs
            .iter()
            .map(|d| (d.as_str(), false))
            .chain(system_include_dirs.iter().map(|d| (d.as_str(), true)));

        for (raw_dir, is_sys) in search_dirs {
            let p = Path::new(raw_dir);
            let resolved_dir = if p.is_absolute() {
                p.to_path_buf()
            } else {
                search_root.join(p)
            };
            if !resolved_dir.is_dir() {
                continue;
            }
            let canon_dir = fs::canonicalize(&resolved_dir).unwrap_or(resolved_dir);
            if !seen_dirs.insert(canon_dir.clone()) {
                continue;
            }
            let headers = scan_header_files_in_dir(&canon_dir, if is_sys { 2 } else { 1 }, 120);
            for cf in headers.iter() {
                if cf.all_def_symbols.get().is_none() && !cf.content.contains(symbol_name) {
                    continue;
                }
                let syms = cached_all_def_symbols(cf);
                if let Some(hit) = syms.get(symbol_name) {
                    let clean = strip_verbatim_prefix(&cf.path);
                    let rel = format_symbol_rel_path(
                        workspace_root,
                        project_root,
                        system_include_dirs,
                        &clean,
                    );
                    return Some(SymbolLocation {
                        name: symbol_name.to_string(),
                        kind: hit.kind.to_string(),
                        file_path: clean.to_string_lossy().replace('\\', "/"),
                        rel_path: rel,
                        start_line: hit.start_line,
                        end_line: hit.end_line,
                        signature: hit.signature.clone(),
                        context_lines: build_context_lines(
                            &cf.content,
                            hit.start_line,
                            hit.end_line,
                            500,
                        ),
                        source_engine: "tree-sitter".to_string(),
                        language: None,
                    });
                }
            }
        }
    }

    // === Priority 5: Bare struct member lookup ONLY when no cursor position was provided (e.g. prose inline code `baudrate`) ===
    if cursor_line.is_none() {
        let preferred = ast_ctx.as_ref().and_then(|c| c.receiver_struct_type.as_deref());
        return lookup_struct_field(
            workspace_root,
            search_root,
            files,
            symbol_name,
            preferred,
            current_code,
            current_lang,
        );
    }

    None
}

fn lookup_struct_field(
    workspace_root: &Path,
    search_root: &Path,
    files: &[Arc<CachedFile>],
    symbol_name: &str,
    preferred_struct: Option<&str>,
    current_code: Option<&str>,
    current_lang: &str,
) -> Option<SymbolLocation> {
    let mut fallback_field: Option<SymbolLocation> = None;

    for cf in files {
        if !cf.has_struct_or_union {
            continue;
        }
        if cf.struct_fields.get().is_none() && !cf.content.contains(symbol_name) {
            continue;
        }
        let fields = cached_struct_fields(cf);
        let mut matched_exact: Option<&CachedStructField> = None;
        let mut matched_first: Option<&CachedStructField> = None;
        for f in fields.iter() {
            if f.field_name == symbol_name {
                if preferred_struct == Some(f.struct_name.as_str()) {
                    matched_exact = Some(f);
                    break;
                }
                if matched_first.is_none() {
                    matched_first = Some(f);
                }
            }
        }
        if let Some(hit) = matched_exact.or(matched_first) {
            let file = &cf.path;
            let rel = file
                .strip_prefix(workspace_root)
                .or_else(|_| file.strip_prefix(search_root))
                .unwrap_or(file)
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            let loc = SymbolLocation {
                name: format!("{}.{symbol_name}", hit.struct_name),
                kind: "field".to_string(),
                file_path: file.to_string_lossy().replace('\\', "/"),
                rel_path: rel,
                start_line: hit.line_no,
                end_line: hit.line_no,
                signature: hit.signature.clone(),
                context_lines: build_context_lines(&cf.content, hit.line_no, hit.line_no, 500),
                source_engine: "tree-sitter".to_string(),
                language: None,
            };
            if matched_exact.is_some() {
                return Some(loc);
            }
            if fallback_field.is_none() {
                fallback_field = Some(loc);
            }
        }
    }
    if fallback_field.is_some() {
        return fallback_field;
    }

    if let Some(code) = current_code {
        if code.contains(symbol_name) && code.contains("struct") {
            let lang = SupportedLang::from_alias(current_lang).unwrap_or(SupportedLang::C);
            if let Some(tree) = with_parser(lang, |p| p.parse(code, None)).flatten() {
                if let Some((struct_name, line_no, sig)) = find_struct_field_in_tree(
                    tree.root_node(),
                    code.as_bytes(),
                    symbol_name,
                    preferred_struct,
                ) {
                    return Some(SymbolLocation {
                        name: format!("{struct_name}.{symbol_name}"),
                        kind: "field".to_string(),
                        file_path: "<current-snippet>".to_string(),
                        rel_path: "当前代码块".to_string(),
                        start_line: line_no,
                        end_line: line_no,
                        signature: sig,
                        context_lines: build_context_lines(code, line_no, line_no, 500),
                        source_engine: "tree-sitter".to_string(),
                        language: Some(current_lang.to_string()),
                    });
                }
            }
        }
    }

    None
}

/// Enumerate top-level symbols across the project for `Ctrl+K` fuzzy lookup.
pub fn list_project_symbols(
    workspace_root: &Path,
    project_root: Option<&Path>,
    limit: usize,
) -> Vec<SymbolSummary> {
    let search_root = project_root.unwrap_or(workspace_root);
    let scanned = scan_project_files(search_root, 180);
    let mut out = Vec::with_capacity(limit.min(256));

    for cf in scanned.files.iter() {
        if out.len() >= limit {
            break;
        }
        let syms = cached_direct_top_symbols(cf);
        if syms.is_empty() {
            continue;
        }
        let file = &cf.path;
        let rel = file
            .strip_prefix(workspace_root)
            .or_else(|_| file.strip_prefix(search_root))
            .unwrap_or(file)
            .to_string_lossy()
            .replace('\\', "/");

        for sym in syms.iter() {
            if out.len() >= limit {
                break;
            }
            out.push(SymbolSummary {
                name: sym.name.clone(),
                kind: sym.kind.to_string(),
                rel_path: rel.clone(),
                line: sym.start_line,
                signature: sym.signature.clone(),
            });
        }
    }

    out
}

/// Parses an `#include` lookup target (`"motor_ctrl.h"` or `<stdint.h>`).
/// Returns `(header_path, is_system_angle_brackets)`.
pub fn parse_include_symbol_name(symbol_name: &str) -> Option<(&str, bool)> {
    let trimmed = symbol_name.trim();
    if trimmed.len() < 3 {
        return None;
    }
    if let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let path = inner.trim();
        if !path.is_empty() {
            return Some((path, false));
        }
    } else if let Some(inner) = trimmed.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        let path = inner.trim();
        if !path.is_empty() {
            return Some((path, true));
        }
    }
    None
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn extract_file_doc_comment(source: &str) -> Option<String> {
    let mut in_block_comment = false;
    for line in source.lines().take(12) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if in_block_comment {
            let ends = trimmed.ends_with("*/");
            if let Some(doc) = peek::clean_comment_line(trimmed) {
                return Some(doc);
            }
            if ends {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.starts_with("//") {
            if let Some(doc) = peek::clean_comment_line(trimmed) {
                return Some(doc);
            }
            continue;
        }
        if trimmed.starts_with("/*") {
            let ends = trimmed.ends_with("*/") && trimmed.len() >= 4;
            if let Some(doc) = peek::clean_comment_line(trimmed) {
                return Some(doc);
            }
            if !ends {
                in_block_comment = true;
            }
            continue;
        }
        break;
    }
    None
}

/// Builds a unified `(SymbolLocation, SymbolPeekInfo)` pair for a resolved `#include` header file.
pub fn build_header_lookup_result(
    workspace_root: &Path,
    project_root: Option<&Path>,
    file_path: &Path,
    raw_include: &str,
    content: &str,
    engine: &str,
) -> (SymbolLocation, SymbolPeekInfo) {
    build_header_lookup_result_with_sysinc(
        workspace_root,
        project_root,
        &[],
        file_path,
        raw_include,
        content,
        engine,
    )
}

pub fn build_header_lookup_result_with_sysinc(
    workspace_root: &Path,
    project_root: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
    raw_include: &str,
    content: &str,
    engine: &str,
) -> (SymbolLocation, SymbolPeekInfo) {
    let clean_file = strip_verbatim_prefix(file_path);
    let rel = format_symbol_rel_path(workspace_root, project_root, system_include_dirs, &clean_file);
    let file_path_str = clean_file.to_string_lossy().replace('\\', "/");
    let basename = clean_file
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| rel.clone());
    let line_count = content.lines().count().max(1);
    let doc_comment = extract_file_doc_comment(content);

    let location = SymbolLocation {
        name: basename,
        kind: "header".to_string(),
        file_path: file_path_str,
        rel_path: rel.clone(),
        start_line: 1,
        end_line: 1,
        signature: format!("#include {raw_include}"),
        context_lines: build_context_lines(content, 1, 1, 500),
        source_engine: engine.to_string(),
        language: None,
    };
    let peek = SymbolPeekInfo {
        kind: "header".to_string(),
        signature: rel,
        scope_label: Some("#include".to_string()),
        meta_right: Some(format!("{line_count} 行")),
        meta_tone: Some("muted".to_string()),
        sub_type: None,
        doc_comment,
        ..Default::default()
    };
    (location, peek)
}

fn shared_dir_prefix_score(a: &str, b: &str) -> usize {
    let a_parts: Vec<&str> = a.split('/').collect();
    let b_parts: Vec<&str> = b.split('/').collect();
    let max_dir = a_parts
        .len()
        .saturating_sub(1)
        .min(b_parts.len().saturating_sub(1));
    let mut score = 0;
    for i in 0..max_dir {
        if a_parts[i].eq_ignore_ascii_case(b_parts[i]) {
            score += 1;
        } else {
            break;
        }
    }
    score
}

/// Resolves a C/C++ `#include` header file across the current file's directory,
/// configured project `include_dirs`, project/workspace roots, and cached workspace files.
pub fn find_include_in_project(
    workspace_root: &Path,
    project_root: Option<&Path>,
    include_dirs: &[String],
    current_rel_path: Option<&str>,
    header_path: &str,
    raw_include: &str,
) -> Option<(SymbolLocation, SymbolPeekInfo)> {
    find_include_in_project_with_sysinc(
        workspace_root,
        project_root,
        include_dirs,
        &[],
        current_rel_path,
        header_path,
        raw_include,
    )
}

/// Resolves a C/C++ `#include` header file across the current file's directory,
/// configured `include_dirs` (`-I`), `system_include_dirs` (`-isystem` / real toolchain / sysinc),
/// project/workspace roots, and cached workspace files.
pub fn find_include_in_project_with_sysinc(
    workspace_root: &Path,
    project_root: Option<&Path>,
    include_dirs: &[String],
    system_include_dirs: &[String],
    current_rel_path: Option<&str>,
    header_path: &str,
    raw_include: &str,
) -> Option<(SymbolLocation, SymbolPeekInfo)> {
    let norm = header_path
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();
    if norm.is_empty() {
        return None;
    }

    let ws_canon = fs::canonicalize(workspace_root).ok();
    let proj_canon = project_root.and_then(|p| fs::canonicalize(p).ok());
    let allowed_extra_roots: Vec<PathBuf> = include_dirs
        .iter()
        .chain(system_include_dirs.iter())
        .filter_map(|d| {
            let p = Path::new(d);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                project_root.unwrap_or(workspace_root).join(p)
            };
            fs::canonicalize(full).ok()
        })
        .collect();

    let try_load = |cand: &Path| -> Option<(SymbolLocation, SymbolPeekInfo)> {
        if !cand.is_file() {
            return None;
        }
        let canon = fs::canonicalize(cand).ok()?;
        let allowed = ws_canon.as_ref().is_some_and(|w| canon.starts_with(w))
            || proj_canon.as_ref().is_some_and(|p| canon.starts_with(p))
            || allowed_extra_roots.iter().any(|r| canon.starts_with(r));
        if !allowed {
            return None;
        }
        let clean = strip_verbatim_prefix(&canon);
        let cached = get_or_load_file(&clean)?;
        Some(build_header_lookup_result_with_sysinc(
            workspace_root,
            project_root,
            system_include_dirs,
            &clean,
            raw_include,
            &cached.content,
            "tree-sitter",
        ))
    };

    // 1. Sibling / relative to current source file directory
    if let Some(cur_rel) = current_rel_path {
        let cur_path = resolve_code_anchor_path(workspace_root, system_include_dirs, cur_rel)
            .unwrap_or_else(|| workspace_root.join(cur_rel));
        if let Some(parent) = cur_path.parent() {
            if let Some(hit) = try_load(&parent.join(&norm)) {
                return Some(hit);
            }
        }
    }

    // 2. Configured include directories (`-I`) followed by system include directories (`-isystem`)
    for inc in include_dirs.iter().chain(system_include_dirs.iter()) {
        let inc_path = Path::new(inc);
        if inc_path.is_absolute() {
            if let Some(hit) = try_load(&inc_path.join(&norm)) {
                return Some(hit);
            }
        } else {
            if let Some(proj) = project_root {
                if let Some(hit) = try_load(&proj.join(inc_path).join(&norm)) {
                    return Some(hit);
                }
            }
            if let Some(hit) = try_load(&workspace_root.join(inc_path).join(&norm)) {
                return Some(hit);
            }
        }
    }

    // 3. Direct under project_root / workspace_root
    if let Some(proj) = project_root {
        if let Some(hit) = try_load(&proj.join(&norm)) {
            return Some(hit);
        }
    }
    if let Some(hit) = try_load(&workspace_root.join(&norm)) {
        return Some(hit);
    }

    // 4. Cached workspace source file scan (exact suffix match first, then basename match)
    let search_root = project_root.unwrap_or(workspace_root);
    let scanned = scan_project_files(search_root, 500);
    let cur_norm = current_rel_path
        .map(|s| s.replace('\\', "/"))
        .unwrap_or_default();
    let suffix = format!("/{norm}");
    let suffix_lower = suffix.to_ascii_lowercase();
    let norm_lower = norm.to_ascii_lowercase();
    let basename = norm.rsplit('/').next().unwrap_or(&norm);
    let basename_lower = basename.to_ascii_lowercase();

    let mut best: Option<(u8, usize, &Arc<CachedFile>)> = None;
    for cf in scanned.files.iter() {
        let rel = cf
            .path
            .strip_prefix(workspace_root)
            .or_else(|_| cf.path.strip_prefix(search_root))
            .unwrap_or(&cf.path)
            .to_string_lossy()
            .replace('\\', "/");
        let rel_lower = rel.to_ascii_lowercase();
        let file_name = cf.path.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let tier = if rel == norm || rel.ends_with(&suffix) {
            Some(3u8)
        } else if rel_lower == norm_lower || rel_lower.ends_with(&suffix_lower) {
            Some(2u8)
        } else if !norm.contains('/') && file_name.eq_ignore_ascii_case(&basename_lower) {
            Some(1u8)
        } else {
            None
        };
        if let Some(t) = tier {
            let prox = if cur_norm.is_empty() {
                0
            } else {
                shared_dir_prefix_score(&cur_norm, &rel)
            };
            let better = match best {
                None => true,
                Some((bt, bp, _)) => t > bt || (t == bt && prox > bp),
            };
            if better {
                best = Some((t, prox, cf));
            }
        }
    }

    best.map(|(_, _, cf)| {
        build_header_lookup_result_with_sysinc(
            workspace_root,
            project_root,
            system_include_dirs,
            &cf.path,
            raw_include,
            &cf.content,
            "tree-sitter",
        )
    })
}
