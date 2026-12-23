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
pub use peek::{build_symbol_peek_info, build_symbol_peek_info_in_scope};

use ast_scope::inspect_cursor_ast_context;
use crate::cache::{
    cached_source_files, get_or_load_file, relative_slash_path, scan_header_files_in_dir,
    scan_project_files, CachedEnumFileIndex, CachedEnumerator, CachedFile, CachedFileIndex,
    CachedStructField, CachedSymbol,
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
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SymbolOrigin {
    WorkspaceFile {
        #[serde(rename = "relPath")]
        rel_path: String,
    },
    CurrentSnippet,
    CurrentDocument,
    Sysinc {
        header: String,
    },
    Toolchain {
        header: String,
    },
    CliDefine,
    MacroVirtual,
}

impl Default for SymbolOrigin {
    fn default() -> Self {
        Self::MacroVirtual
    }
}

impl SymbolOrigin {
    pub fn from_display_rel(rel: &str) -> Self {
        let norm = rel.trim().replace('\\', "/");
        if let Some(header) = norm.strip_prefix("sysinc/") {
            Self::Sysinc {
                header: header.trim_start_matches('/').to_string(),
            }
        } else if let Some(header) = norm.strip_prefix("toolchain/") {
            Self::Toolchain {
                header: header.trim_start_matches('/').to_string(),
            }
        } else {
            Self::WorkspaceFile {
                rel_path: norm.trim_start_matches("./").to_string(),
            }
        }
    }

    pub fn is_real_file(&self) -> bool {
        matches!(
            self,
            Self::WorkspaceFile { .. } | Self::Sysinc { .. } | Self::Toolchain { .. }
        )
    }

    pub fn is_virtual_macro(&self) -> bool {
        matches!(self, Self::CliDefine | Self::MacroVirtual)
    }

    pub fn short_filename(&self) -> Option<String> {
        let rel = match self {
            Self::WorkspaceFile { rel_path } => rel_path.as_str(),
            Self::Sysinc { header } | Self::Toolchain { header } => header.as_str(),
            Self::CurrentSnippet
            | Self::CurrentDocument
            | Self::CliDefine
            | Self::MacroVirtual => return None,
        };
        let base = rel.rsplit('/').next().unwrap_or(rel).trim();
        if base.is_empty() {
            None
        } else {
            Some(base.to_string())
        }
    }

    /// Quiet source badge for hover peek eyebrows: prefers short filename for real files
    /// and falls back to truthful document/snippet origin so peek cards never render an orphan dot.
    pub fn peek_scope_label(&self) -> Option<String> {
        if let Some(short) = self.short_filename() {
            return Some(short);
        }
        match self {
            Self::CurrentDocument => Some("当前文档".to_string()),
            Self::CurrentSnippet => Some("当前代码块".to_string()),
            Self::CliDefine => Some("编译参数 (-D)".to_string()),
            Self::WorkspaceFile { .. }
            | Self::Sysinc { .. }
            | Self::Toolchain { .. }
            | Self::MacroVirtual => None,
        }
    }

    pub fn display_rel_path(&self) -> String {
        match self {
            Self::WorkspaceFile { rel_path } => rel_path.clone(),
            Self::CurrentSnippet => "当前代码块".to_string(),
            Self::CurrentDocument => "当前文档".to_string(),
            Self::Sysinc { header } => format!("sysinc/{header}"),
            Self::Toolchain { header } => format!("toolchain/{header}"),
            Self::CliDefine => "编译参数 (-D)".to_string(),
            Self::MacroVirtual => "宏定义".to_string(),
        }
    }

    pub fn virtual_file_tag(&self) -> &'static str {
        match self {
            Self::CurrentSnippet => "<current-snippet>",
            Self::CurrentDocument => "<current-document>",
            Self::CliDefine => "<cli-define>",
            Self::MacroVirtual => "<macro>",
            Self::WorkspaceFile { .. } | Self::Sysinc { .. } | Self::Toolchain { .. } => "",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocation {
    pub name: String,
    pub kind: String, // "function" | "struct" | "enum" | "macro" | "typedef" | "variable" | "label"
    pub origin: SymbolOrigin,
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
pub struct PeekFieldRow {
    /// Formatted byte/bitfield offset (e.g. `+0x00`, `+0x04 [2:0]`, `+0x0D`)
    pub offset: String,
    /// C type name (e.g. `uint32_t`, `bool`, or `pad` for alignment padding)
    pub type_name: String,
    /// Field declarator name (e.g. `pulse_cnt`, `buf[16]`, or `3 B` for padding)
    pub name: String,
    /// True when this row represents compiler alignment padding
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_padding: bool,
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
    /// Optional explicit syntax language for signature highlighting ("c" | "asm" | "ld")
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Optional compact struct/union field layout preview rows (ONLY populated for struct/union type hovers)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub struct_fields: Option<Vec<PeekFieldRow>>,
    /// Number of omitted real fields when a large struct/union exceeds the compact hover preview cap
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub struct_fields_omitted: Option<usize>,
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
            // Only index file-scope global/static variable declarations here
            // so local stack declarations never masquerade as project-wide symbols.
            let is_top_level = node.parent().map_or(false, |p| {
                matches!(
                    p.kind(),
                    "translation_unit"
                        | "preproc_if"
                        | "preproc_ifdef"
                        | "preproc_else"
                        | "preproc_elif"
                        | "declaration_list"
                        | "linkage_specification"
                )
            });
            if !is_top_level {
                return None;
            }
            let decl = node.child_by_field_name("declarator")?;
            // Skip forward function prototypes (including pointer-returning `uint8_t *foo(void);`);
            // prefer actual function definitions.
            if is_function_declarator(decl) {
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
        _ => None,
    }
}

fn is_function_declarator(mut node: Node) -> bool {
    loop {
        match node.kind() {
            "function_declarator" => return true,
            "pointer_declarator" | "parenthesized_declarator" | "attributed_declarator" => {
                if let Some(inner) = node.child_by_field_name("declarator") {
                    node = inner;
                    continue;
                }
                return false;
            }
            _ => return false,
        }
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
            if let Some((name, kind)) = symbol_name_and_kind(node, bytes) {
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
            }
        }

        // 2. All definition symbols
        if let Some((name, _)) = symbol_name_and_kind(node, bytes) {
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
                let (_, kind) =
                    symbol_name_and_kind(target_node, bytes).unwrap_or((name, "symbol"));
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
        }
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

fn cached_all_def_symbols(file: &CachedFile) -> &HashMap<String, CachedSymbol> {
    &cached_file_index(file).all_def_symbols
}

fn cached_direct_top_symbols(file: &CachedFile) -> &[CachedSymbol] {
    &cached_file_index(file).direct_top_symbols
}

fn cached_struct_fields(file: &CachedFile) -> &[CachedStructField] {
    &cached_file_index(file).struct_fields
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
    format_symbol_rel_path_in_scope(
        Some(workspace_root),
        project_root,
        None,
        system_include_dirs,
        file_path,
    )
}

pub fn classify_symbol_path_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
) -> (SymbolOrigin, String) {
    let clean_file = strip_verbatim_prefix(file_path);
    let file_norm = clean_file.to_string_lossy().replace('\\', "/");

    // 1. Friendly display for EMDE's bare-metal sysinc shims (`.emde/cache/sysinc/stdint.h` -> `sysinc/stdint.h`)
    if let Some(ws) = workspace_root {
        let ws_sysinc = strip_verbatim_prefix(&ws.join(".emde").join("cache").join("sysinc"));
        if let Ok(sub) = clean_file.strip_prefix(&ws_sysinc) {
            let header = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
                .to_string();
            let origin = SymbolOrigin::Sysinc { header };
            let rel = origin.display_rel_path();
            return (origin, rel);
        }
    }
    if let Some((_, tail)) = file_norm.split_once("/.emde/cache/sysinc/") {
        let header = tail.trim_start_matches('/');
        if !header.is_empty() {
            let origin = SymbolOrigin::Sysinc {
                header: header.to_string(),
            };
            let rel = origin.display_rel_path();
            return (origin, rel);
        }
    }

    // 2. Normal workspace / project / standalone document-directory relative path
    if let Some(ws) = workspace_root {
        let clean_ws = strip_verbatim_prefix(ws);
        if let Ok(sub) = clean_file.strip_prefix(&clean_ws) {
            let rel = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            return (
                SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
                rel,
            );
        }
    }
    if let Some(proj) = project_root {
        let clean_proj = strip_verbatim_prefix(proj);
        if let Ok(sub) = clean_file.strip_prefix(&clean_proj) {
            let rel = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            return (
                SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
                rel,
            );
        }
    }
    if let Some(dir) = doc_dir {
        let clean_dir = strip_verbatim_prefix(dir);
        if let Ok(sub) = clean_file.strip_prefix(&clean_dir) {
            let rel = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            return (
                SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
                rel,
            );
        }
    }

    // 3. External configured toolchain / shared sysinc directory -> `sysinc/<subpath>` or `toolchain/<subpath>`
    for sys_dir in system_include_dirs {
        let sd = strip_verbatim_prefix(Path::new(sys_dir));
        let sd_canon = fs::canonicalize(&sd)
            .map(|p| strip_verbatim_prefix(&p))
            .unwrap_or(sd);
        if let Ok(sub) = clean_file.strip_prefix(&sd_canon) {
            let header = sub
                .to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches('/')
                .to_string();
            let origin = if sd_canon
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("sysinc"))
            {
                SymbolOrigin::Sysinc { header }
            } else {
                SymbolOrigin::Toolchain { header }
            };
            let rel = origin.display_rel_path();
            return (origin, rel);
        }
    }

    let rel = file_norm.trim_start_matches("./").to_string();
    (
        SymbolOrigin::WorkspaceFile {
            rel_path: rel.clone(),
        },
        rel,
    )
}

pub fn format_symbol_rel_path_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
) -> String {
    classify_symbol_path_in_scope(
        workspace_root,
        project_root,
        doc_dir,
        system_include_dirs,
        file_path,
    )
    .1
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
    resolve_code_anchor_path_in_scope(Some(workspace_root), None, system_include_dirs, rel_path)
}

/// Scope-aware variant supporting both workspace anchors and standalone `doc_dir` / shared `sysinc/`.
pub fn resolve_code_anchor_path_in_scope(
    workspace_root: Option<&Path>,
    doc_dir: Option<&Path>,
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
        if let Some(ws) = workspace_root {
            let cand = ws
                .join(".emde")
                .join("cache")
                .join("sysinc")
                .join(sub_path);
            if cand.is_file() {
                return Some(cand);
            }
        }
        for sys_dir in system_include_dirs {
            let sd = Path::new(sys_dir);
            if sd
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("sysinc"))
            {
                let cand = sd.join(sub_path);
                if cand.is_file() {
                    return Some(cand);
                }
            }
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
    if let Some(ws) = workspace_root {
        let cand = ws.join(rel_p);
        if cand.is_file() {
            return Some(cand);
        }
    }
    if let Some(dir) = doc_dir {
        let cand = dir.join(rel_p);
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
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
    find_symbol_in_scope(
        Some(workspace_root),
        project_root,
        None,
        symbol_name,
        current_code,
        None,
        current_lang,
        cursor_line,
        cursor_col,
        anchor_rel_path,
        anchor_start_line,
        include_dirs,
        system_include_dirs,
    )
}

fn find_symbol_in_snippet(
    code: &str,
    current_lang: &str,
    symbol_name: &str,
    origin: SymbolOrigin,
) -> Option<SymbolLocation> {
    if !code.contains(symbol_name) {
        return None;
    }
    let file_path = origin.virtual_file_tag().to_string();
    let rel_path = origin.display_rel_path();
    if asm_ld::is_asm_lang(current_lang) {
        if let Some(hit) = asm_ld::extract_asm_symbols(code)
            .into_iter()
            .find(|s| s.name == symbol_name)
        {
            return Some(SymbolLocation {
                name: symbol_name.to_string(),
                kind: hit.kind.to_string(),
                origin,
                file_path,
                rel_path,
                start_line: hit.start_line,
                end_line: hit.end_line,
                signature: hit.signature,
                context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                source_engine: "tree-sitter".to_string(),
                language: Some(current_lang.to_string()),
            });
        }
        return None;
    }
    if asm_ld::is_linker_lang(current_lang) {
        if let Some(hit) = asm_ld::extract_linker_symbols(code)
            .into_iter()
            .find(|s| s.name == symbol_name)
        {
            return Some(SymbolLocation {
                name: symbol_name.to_string(),
                kind: hit.kind.to_string(),
                origin,
                file_path,
                rel_path,
                start_line: hit.start_line,
                end_line: hit.end_line,
                signature: hit.signature,
                context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                source_engine: "tree-sitter".to_string(),
                language: Some(current_lang.to_string()),
            });
        }
        return None;
    }
    let lang = SupportedLang::from_alias(current_lang).unwrap_or(SupportedLang::C);
    if let Some(tree) = with_parser(lang, |p| p.parse(code, None)).flatten() {
        if let Some(node) = find_symbol_node(tree.root_node(), code.as_bytes(), symbol_name) {
            let (_, kind) =
                symbol_name_and_kind(node, code.as_bytes()).unwrap_or((symbol_name, "symbol"));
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
                origin,
                file_path,
                rel_path,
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
                origin,
                file_path,
                rel_path,
                start_line: hit.start_line,
                end_line: hit.end_line,
                signature: hit.signature,
                context_lines: build_context_lines(code, hit.start_line, hit.end_line, 500),
                source_engine: "tree-sitter".to_string(),
                language: Some(current_lang.to_string()),
            });
        }
    }
    None
}

/// Scope-aware symbol search unified across Workspace mode and StandaloneDocument mode.
/// When `workspace_root` is `None`, never scans arbitrary directories on disk, while still
/// resolving local scope, active snippet, same-document peer code blocks, and shared `sysinc/`.
#[allow(clippy::too_many_arguments)]
pub fn find_symbol_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    symbol_name: &str,
    current_code: Option<&str>,
    peer_code: Option<&str>,
    current_lang: &str,
    cursor_line: Option<usize>,
    cursor_col: Option<usize>,
    anchor_rel_path: Option<&str>,
    anchor_start_line: Option<usize>,
    include_dirs: &[String],
    system_include_dirs: &[String],
) -> Option<SymbolLocation> {
    let search_root = project_root.or(workspace_root);

    // === File-Local GAS Label Fast Path (`.Lenter_main`, `.Lbss_loop`) ===
    // Strictly scoped to the current file / current snippet (never resolves across unrelated files).
    if asm_ld::is_asm_lang(current_lang) && asm_ld::is_asm_local_label(symbol_name) {
        if let (Some(ws), Some(rel)) = (workspace_root, anchor_rel_path) {
            let abs_path = ws.join(rel);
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
                        origin: SymbolOrigin::from_display_rel(&norm_rel),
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
                let origin = SymbolOrigin::CurrentSnippet;
                return Some(SymbolLocation {
                    name: hit.name,
                    kind: hit.kind.to_string(),
                    file_path: origin.virtual_file_tag().to_string(),
                    rel_path: origin.display_rel_path(),
                    origin,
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
                if let (Some(ws), Some(rel)) = (workspace_root, anchor_rel_path) {
                    let abs_path = ws.join(rel);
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
                        let norm_rel = rel.replace('\\', "/").trim_start_matches("./").to_string();
                        return Some(SymbolLocation {
                            name: local.name.clone(),
                            kind: local.kind.to_string(),
                            origin: SymbolOrigin::from_display_rel(&norm_rel),
                            file_path: abs_path.to_string_lossy().replace('\\', "/"),
                            rel_path: norm_rel,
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
                    let origin = SymbolOrigin::CurrentSnippet;
                    return Some(SymbolLocation {
                        name: local.name.clone(),
                        kind: local.kind.to_string(),
                        file_path: origin.virtual_file_tag().to_string(),
                        rel_path: origin.display_rel_path(),
                        origin,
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

    // Only scan project files when an actual workspace is active (zero disk scan in standalone mode)
    let scanned = search_root.map(scan_project_files);
    let files: &[Arc<CachedFile>] = scanned
        .as_ref()
        .map(|s| s.impl_first_files.as_slice())
        .unwrap_or(&[]);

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
                peer_code,
                current_lang,
            ) {
                return Some(hit);
            }
        }
    }

    // === Priority 3: Top-level Project Symbols (functions, structs, enums, macros, typedefs, globals, ASM labels, LD symbols) ===
    // Pure `extern` forward declarations (without initializer) defer to real definitions in `.c`, `.S`, or `.ld` files.
    if let Some(ws) = workspace_root {
        let sr = search_root.unwrap_or(ws);
        let mut extern_fallback: Option<SymbolLocation> = None;
        for cf in files.iter() {
            if cf.ast_index.get().is_none() && !cf.content.contains(symbol_name) {
                continue;
            }
            let syms = cached_all_def_symbols(cf);
            if let Some(hit) = syms.get(symbol_name) {
                let file = &cf.path;
                let rel = relative_slash_path(file, &[ws, sr]);

                let loc = SymbolLocation {
                    name: symbol_name.to_string(),
                    kind: hit.kind.to_string(),
                    origin: SymbolOrigin::WorkspaceFile {
                        rel_path: rel.clone(),
                    },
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
    }

    // === Priority 4: Top-level symbol declared inside the current Markdown code block itself ===
    if let Some(code) = current_code {
        if let Some(loc) =
            find_symbol_in_snippet(code, current_lang, symbol_name, SymbolOrigin::CurrentSnippet)
        {
            return Some(loc);
        }
    }

    // === Priority 4.2: Top-level symbol declared in peer code blocks of the SAME Markdown document ===
    if let Some(peer) = peer_code {
        if let Some(loc) =
            find_symbol_in_snippet(peer, current_lang, symbol_name, SymbolOrigin::CurrentDocument)
        {
            return Some(loc);
        }
    }

    // === Priority 4.5: Configured Include & System Include Directories (`-I` then `-isystem` / shared `sysinc/`) ===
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
            } else if let Some(sr) = search_root {
                sr.join(p)
            } else {
                continue;
            };
            if !resolved_dir.is_dir() {
                continue;
            }
            let canon_dir = fs::canonicalize(&resolved_dir).unwrap_or(resolved_dir);
            if !seen_dirs.insert(canon_dir.clone()) {
                continue;
            }
            let headers = scan_header_files_in_dir(&canon_dir, if is_sys { 2 } else { 1 }, 512);
            for cf in headers.iter() {
                if cf.ast_index.get().is_none() && !cf.content.contains(symbol_name) {
                    continue;
                }
                let syms = cached_all_def_symbols(cf);
                if let Some(hit) = syms.get(symbol_name) {
                    let clean = strip_verbatim_prefix(&cf.path);
                    let (origin, rel) = classify_symbol_path_in_scope(
                        workspace_root,
                        project_root,
                        doc_dir,
                        system_include_dirs,
                        &clean,
                    );
                    return Some(SymbolLocation {
                        name: symbol_name.to_string(),
                        kind: hit.kind.to_string(),
                        origin,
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
            peer_code,
            current_lang,
        );
    }

    None
}

#[allow(clippy::too_many_arguments)]
fn is_header_path(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("h" | "hpp" | "hh" | "hxx")
    )
}

fn lookup_struct_field(
    workspace_root: Option<&Path>,
    search_root: Option<&Path>,
    files: &[Arc<CachedFile>],
    symbol_name: &str,
    preferred_struct: Option<&str>,
    current_code: Option<&str>,
    peer_code: Option<&str>,
    current_lang: &str,
) -> Option<SymbolLocation> {
    let mut fallback_field: Option<SymbolLocation> = None;

    // Canonical C/C++ struct/union type definitions live in headers (`.h`/`.hpp`); scan headers first.
    let ordered = files
        .iter()
        .filter(|cf| is_header_path(&cf.path))
        .chain(files.iter().filter(|cf| !is_header_path(&cf.path)));

    for cf in ordered {
        if !cf.has_struct_or_union {
            continue;
        }
        if cf.ast_index.get().is_none() && !cf.content.contains(symbol_name) {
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
            let mut roots = Vec::with_capacity(2);
            if let Some(ws) = workspace_root {
                roots.push(ws);
            }
            if let Some(sr) = search_root {
                roots.push(sr);
            }
            let rel = relative_slash_path(file, &roots);
            let loc = SymbolLocation {
                name: format!("{}.{symbol_name}", hit.struct_name),
                kind: "field".to_string(),
                origin: SymbolOrigin::WorkspaceFile {
                    rel_path: rel.clone(),
                },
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

    for (snippet_opt, origin) in [
        (current_code, SymbolOrigin::CurrentSnippet),
        (peer_code, SymbolOrigin::CurrentDocument),
    ] {
        if let Some(code) = snippet_opt {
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
                            file_path: origin.virtual_file_tag().to_string(),
                            rel_path: origin.display_rel_path(),
                            origin,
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
    let scanned = scan_project_files(search_root);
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
        let rel = relative_slash_path(file, &[workspace_root, search_root]);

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
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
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
    build_header_lookup_result_in_scope(
        Some(workspace_root),
        project_root,
        None,
        system_include_dirs,
        file_path,
        raw_include,
        content,
        engine,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_header_lookup_result_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
    system_include_dirs: &[String],
    file_path: &Path,
    raw_include: &str,
    content: &str,
    engine: &str,
) -> (SymbolLocation, SymbolPeekInfo) {
    let clean_file = strip_verbatim_prefix(file_path);
    let (origin, rel) = classify_symbol_path_in_scope(
        workspace_root,
        project_root,
        doc_dir,
        system_include_dirs,
        &clean_file,
    );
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
        origin,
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
    find_include_in_scope(
        Some(workspace_root),
        project_root,
        None,
        include_dirs,
        system_include_dirs,
        current_rel_path,
        header_path,
        raw_include,
    )
}

/// Scope-aware `#include` resolution:
/// - Workspace mode: current file dir -> `-I` -> `-isystem` -> project/workspace root -> cached workspace files.
/// - StandaloneDocument mode (`workspace_root: None`): O(1) explicit probes under `doc_dir` (and direct `inc`/`include`)
///   + shared `system_include_dirs` (`sysinc/stdint.h`, etc.), with ZERO recursive directory scanning.
#[allow(clippy::too_many_arguments)]
pub fn find_include_in_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    doc_dir: Option<&Path>,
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

    let ws_canon = workspace_root.and_then(|w| fs::canonicalize(w).ok());
    let proj_canon = project_root.and_then(|p| fs::canonicalize(p).ok());
    let doc_dir_canon = doc_dir.and_then(|d| fs::canonicalize(d).ok());
    let base_for_rel = project_root.or(workspace_root);
    let allowed_extra_roots: Vec<PathBuf> = include_dirs
        .iter()
        .chain(system_include_dirs.iter())
        .filter_map(|d| {
            let p = Path::new(d);
            let full = if p.is_absolute() {
                p.to_path_buf()
            } else {
                base_for_rel?.join(p)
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
            || doc_dir_canon.as_ref().is_some_and(|d| canon.starts_with(d))
            || allowed_extra_roots.iter().any(|r| canon.starts_with(r));
        if !allowed {
            return None;
        }
        let clean = strip_verbatim_prefix(&canon);
        let cached = get_or_load_file(&clean)?;
        Some(build_header_lookup_result_in_scope(
            workspace_root,
            project_root,
            doc_dir,
            system_include_dirs,
            &clean,
            raw_include,
            &cached.content,
            "tree-sitter",
        ))
    };

    // 1. Sibling / relative to current source file directory or standalone `doc_dir` (O(1) probes)
    if let Some(cur_rel) = current_rel_path {
        let cur_path = resolve_code_anchor_path_in_scope(
            workspace_root,
            doc_dir,
            system_include_dirs,
            cur_rel,
        )
        .or_else(|| workspace_root.map(|ws| ws.join(cur_rel)));
        if let Some(parent) = cur_path.as_deref().and_then(Path::parent) {
            if let Some(hit) = try_load(&parent.join(&norm)) {
                return Some(hit);
            }
        }
    }
    if let Some(dir) = doc_dir {
        for base in [dir.to_path_buf(), dir.join("inc"), dir.join("include")] {
            if let Some(hit) = try_load(&base.join(&norm)) {
                return Some(hit);
            }
        }
    }

    // 2. Configured include directories (`-I`) followed by system include directories (`-isystem` / shared `sysinc/`)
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
            if let Some(ws) = workspace_root {
                if let Some(hit) = try_load(&ws.join(inc_path).join(&norm)) {
                    return Some(hit);
                }
            }
        }
    }

    // 3. Direct under project_root / workspace_root
    if let Some(proj) = project_root {
        if let Some(hit) = try_load(&proj.join(&norm)) {
            return Some(hit);
        }
    }
    if let Some(ws) = workspace_root {
        if let Some(hit) = try_load(&ws.join(&norm)) {
            return Some(hit);
        }
    }

    // 4. Cached workspace source file scan (Workspace mode ONLY — never scan disk in StandaloneDocument mode)
    let ws = workspace_root?;
    let search_root = project_root.unwrap_or(ws);
    let scanned = scan_project_files(search_root);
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
        let rel = relative_slash_path(&cf.path, &[ws, search_root]);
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
        build_header_lookup_result_in_scope(
            workspace_root,
            project_root,
            doc_dir,
            system_include_dirs,
            &cf.path,
            raw_include,
            &cf.content,
            "tree-sitter",
        )
    })
}
