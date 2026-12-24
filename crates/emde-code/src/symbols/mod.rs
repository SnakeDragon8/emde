mod asm_ld;
mod ast_scope;
mod include;
mod index;
mod paths;
mod peek;
#[cfg(test)]
mod tests;

pub use include::{
    build_header_lookup_result, build_header_lookup_result_in_scope,
    build_header_lookup_result_with_sysinc, find_include_in_project,
    find_include_in_project_with_sysinc, find_include_in_scope, parse_include_symbol_name,
};
pub(crate) use index::{cached_enums_index, cached_file_index};
use index::{
    cached_all_def_symbols, cached_direct_top_symbols, cached_struct_fields,
    extract_hidden_pointer_typedefs_from_str,
};
pub use paths::{
    classify_symbol_path_in_scope, format_symbol_rel_path, format_symbol_rel_path_in_scope,
    resolve_code_anchor_path, resolve_code_anchor_path_in_scope,
};
pub use asm_ld::{
    eval_asm_constant_info, eval_linker_symbol_info, is_asm_lang, is_asm_local_label, is_asm_path,
    is_linker_lang, is_linker_path,
};
pub use ast_scope::enrich_definition_span;
pub use peek::{build_symbol_peek_info, build_symbol_peek_info_in_scope};

use ast_scope::inspect_cursor_ast_context;
use crate::cache::{
    get_or_load_file, relative_slash_path, scan_header_files_in_dir, scan_project_files,
    CachedFile, CachedStructField,
};
use emde_core::fs::normalize_path as strip_verbatim_prefix;
#[cfg(test)]
use crate::make_parser;
use crate::{with_parser, SupportedLang};
use serde::{Deserialize, Serialize};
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

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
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
    #[default]
    MacroVirtual,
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
            node.child_by_field_name("body")?;
            let name = node.child_by_field_name("name")?;
            Some((node_text(name, source), "struct"))
        }
        "enum_specifier" => {
            node.child_by_field_name("body")?;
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
            let is_top_level = node.parent().is_some_and(|p| {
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

pub(super) fn is_function_declarator(mut node: Node) -> bool {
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
                            if preferred_struct.is_some_and(|ps| ps == struct_name) {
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
        if let Some(rel) = anchor_rel_path {
            if let Some(abs_path) = resolve_code_anchor_path_in_scope(
                workspace_root,
                project_root,
                doc_dir,
                system_include_dirs,
                rel,
            ) {
                let full_src = current_code
                    .filter(|c| c.contains(symbol_name) && anchor_start_line.unwrap_or(1) == 1)
                    .map(|c| c.to_string())
                    .or_else(|| get_or_load_file(&abs_path).map(|f| f.content.as_str().to_string()));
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
                if let Some(rel) = anchor_rel_path {
                    if let Some(abs_path) = resolve_code_anchor_path_in_scope(
                        workspace_root,
                        project_root,
                        doc_dir,
                        system_include_dirs,
                        rel,
                    ) {
                        if let Some(full_src) =
                            get_or_load_file(&abs_path).map(|f| Arc::clone(&f.content))
                        {
                            let abs_line =
                                anchor_start_line.unwrap_or(1).saturating_sub(1) + local.line_1based;
                            let clamped_line =
                                abs_line.max(1).min(full_src.lines().count().max(1));
                            let sig = full_src
                                .lines()
                                .nth(clamped_line.saturating_sub(1))
                                .unwrap_or(&local.signature)
                                .trim()
                                .to_string();
                            let norm_rel =
                                rel.replace('\\', "/").trim_start_matches("./").to_string();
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

#[allow(clippy::too_many_arguments)]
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
    let mut primary = Vec::with_capacity(limit.min(256));
    let mut secondary = Vec::with_capacity(limit.min(256));
    const MAX_MACROS_PER_FILE: usize = 16;

    for cf in scanned.files.iter() {
        let syms = cached_direct_top_symbols(cf);
        if syms.is_empty() {
            continue;
        }
        let file = &cf.path;
        let rel = relative_slash_path(file, &[workspace_root, search_root]);
        let mut macros_from_file = 0usize;

        for sym in syms.iter() {
            let is_primary = matches!(
                sym.kind,
                "function" | "struct" | "union" | "enum" | "typedef" | "class"
            );
            let item = SymbolSummary {
                name: sym.name.clone(),
                kind: sym.kind.to_string(),
                rel_path: rel.clone(),
                line: sym.start_line,
                signature: sym.signature.clone(),
            };
            if is_primary {
                if primary.len() < limit {
                    primary.push(item);
                }
            } else {
                if sym.kind == "macro" {
                    if macros_from_file >= MAX_MACROS_PER_FILE {
                        continue;
                    }
                    macros_from_file += 1;
                }
                if secondary.len() < limit {
                    secondary.push(item);
                }
            }
        }
    }

    if primary.len() < limit {
        let remaining = limit - primary.len();
        primary.extend(secondary.into_iter().take(remaining));
    }
    primary
}
