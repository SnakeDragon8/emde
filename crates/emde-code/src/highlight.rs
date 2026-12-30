use crate::c_preprocess::{MaskedQualifier, MaskedQualifierKind};
use crate::cache::{CachedAnchorScope, CachedFile, CachedFunctionScope};
use crate::fold::{extract_folds_from_tree, FoldRange};
use crate::highlight_inline_asm::{
    emit_bare_asm_spans, emit_inline_asm_string_spans, scan_c_inline_asm_regions, BareAsmBlock,
};
use crate::{parse_tree, parse_tree_with_prep, SupportedLang};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tree_sitter::{Node, Tree};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodeSyntaxResult {
    pub spans: Vec<HighlightSpan>,
    pub folds: Vec<FoldRange>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HighlightSpan {
    pub start_byte: usize,
    pub end_byte: usize,
    /// "keyword" | "type" | "builtin-type" | "string" | "number" | "comment" | "function"
    /// | "preproc" | "operator" | "property" | "variable" | "parameter" | "global"
    pub kind: String,
    /// Authoritative AST/lexer navigation role: "symbol" | "include" | "number" (omitted when non-navigable).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

impl HighlightSpan {
    #[inline]
    pub(crate) fn plain(start_byte: usize, end_byte: usize, kind: &str) -> Self {
        Self {
            start_byte,
            end_byte,
            kind: kind.to_string(),
            role: None,
        }
    }

    #[inline]
    pub(crate) fn with_role(
        start_byte: usize,
        end_byte: usize,
        kind: &str,
        role: Option<&'static str>,
    ) -> Self {
        Self {
            start_byte,
            end_byte,
            kind: kind.to_string(),
            role: role.map(str::to_string),
        }
    }
}

#[derive(Default)]
struct ScopeContext<'a> {
    params: HashSet<&'a str>,
    locals: HashSet<&'a str>,
}

/// Run Tree-sitter static syntax highlighting on a code snippet.
/// Returns sorted non-overlapping byte-offset spans; gracefully handles truncated/incomplete code.
pub fn highlight_code(language: &str, code: &str) -> Vec<HighlightSpan> {
    highlight_code_with_anchor(language, code, None, None)
}

/// Run Tree-sitter static syntax highlighting AND multi-line fold extraction in a SINGLE AST parse.
pub fn analyze_code_syntax(language: &str, code: &str) -> CodeSyntaxResult {
    analyze_code_syntax_with_anchor(language, code, None, None)
}

/// Run Tree-sitter static syntax highlighting AND fold extraction from ONE shared AST parse,
/// reusing the cached per-file anchor scope table on `CachedFile` so multiple anchored excerpts
/// from the same large `.c/.h` file parse that file only once.
pub fn analyze_code_syntax_with_cached_anchor(
    language: &str,
    code: &str,
    cached_anchor: Option<&CachedFile>,
    anchor_start_line: Option<usize>,
) -> CodeSyntaxResult {
    if code.is_empty() {
        return CodeSyntaxResult {
            spans: Vec::new(),
            folds: Vec::new(),
        };
    }
    let Some(lang) = SupportedLang::from_alias(language) else {
        return CodeSyntaxResult {
            spans: Vec::new(),
            folds: Vec::new(),
        };
    };
    let Some((tree, prep)) = parse_tree_with_prep(lang, code) else {
        return CodeSyntaxResult {
            spans: Vec::new(),
            folds: Vec::new(),
        };
    };
    let spans = highlight_from_tree(
        lang,
        code,
        &tree,
        prep.masked(),
        cached_anchor.map(|cf| cf.content.as_str()),
        cached_anchor,
        anchor_start_line,
    );
    let folds = if code.contains('\n') {
        extract_folds_from_tree(tree.root_node())
    } else {
        Vec::new()
    };
    CodeSyntaxResult { spans, folds }
}

/// Run Tree-sitter static syntax highlighting AND fold extraction from ONE shared AST parse,
/// optionally inheriting real file-level globals and enclosing-function scopes from `anchor_source`.
pub fn analyze_code_syntax_with_anchor(
    language: &str,
    code: &str,
    anchor_source: Option<&str>,
    anchor_start_line: Option<usize>,
) -> CodeSyntaxResult {
    if code.is_empty() {
        return CodeSyntaxResult {
            spans: Vec::new(),
            folds: Vec::new(),
        };
    }
    let Some(lang) = SupportedLang::from_alias(language) else {
        return CodeSyntaxResult {
            spans: Vec::new(),
            folds: Vec::new(),
        };
    };
    let Some((tree, prep)) = parse_tree_with_prep(lang, code) else {
        return CodeSyntaxResult {
            spans: Vec::new(),
            folds: Vec::new(),
        };
    };
    let spans = highlight_from_tree(
        lang,
        code,
        &tree,
        prep.masked(),
        anchor_source,
        None,
        anchor_start_line,
    );
    let folds = if code.contains('\n') {
        extract_folds_from_tree(tree.root_node())
    } else {
        Vec::new()
    };
    CodeSyntaxResult { spans, folds }
}

/// Run Tree-sitter static syntax highlighting reusing the cached per-file anchor scope table.
pub fn highlight_code_with_cached_anchor(
    language: &str,
    code: &str,
    cached_anchor: Option<&CachedFile>,
    anchor_start_line: Option<usize>,
) -> Vec<HighlightSpan> {
    if code.is_empty() {
        return Vec::new();
    }
    let Some(lang) = SupportedLang::from_alias(language) else {
        return Vec::new();
    };
    let Some((tree, prep)) = parse_tree_with_prep(lang, code) else {
        return Vec::new();
    };
    highlight_from_tree(
        lang,
        code,
        &tree,
        prep.masked(),
        cached_anchor.map(|cf| cf.content.as_str()),
        cached_anchor,
        anchor_start_line,
    )
}

/// Run Tree-sitter static syntax highlighting on a code snippet, optionally inheriting real
/// file-level globals and enclosing-function parameter/local scopes from `anchor_source`
/// (e.g. when highlighting an `<!-- emde:src="..." region="..." -->` excerpt).
pub fn highlight_code_with_anchor(
    language: &str,
    code: &str,
    anchor_source: Option<&str>,
    anchor_start_line: Option<usize>,
) -> Vec<HighlightSpan> {
    if code.is_empty() {
        return Vec::new();
    }
    let Some(lang) = SupportedLang::from_alias(language) else {
        return Vec::new();
    };
    let Some((tree, prep)) = parse_tree_with_prep(lang, code) else {
        return Vec::new();
    };
    highlight_from_tree(
        lang,
        code,
        &tree,
        prep.masked(),
        anchor_source,
        None,
        anchor_start_line,
    )
}

fn collect_all_function_scopes(
    node: Node,
    source: &[u8],
    out: &mut Vec<CachedFunctionScope>,
) {
    if node.kind() == "function_definition" {
        let mut params = HashSet::new();
        let mut locals = HashSet::new();
        collect_function_scopes(node, source, &mut params, &mut locals);
        out.push(CachedFunctionScope {
            start_row: node.start_position().row,
            end_row: node.end_position().row,
            params: params.into_iter().map(str::to_string).collect(),
            locals: locals.into_iter().map(str::to_string).collect(),
        });
        return;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if matches!(
            child.kind(),
            "translation_unit"
                | "preproc_ifdef"
                | "preproc_if"
                | "preproc_else"
                | "preproc_elif"
                | "linkage_specification"
                | "namespace_definition"
                | "declaration_list"
                | "class_specifier"
                | "struct_specifier"
                | "field_declaration_list"
        ) || child.kind() == "function_definition"
        {
            collect_all_function_scopes(child, source, out);
        }
    }
}

fn get_or_build_anchor_scope(lang: SupportedLang, cf: &CachedFile) -> std::sync::Arc<CachedAnchorScope> {
    std::sync::Arc::clone(cf.anchor_scope.get_or_init(|| {
        let mut built = CachedAnchorScope::default();
        if let Some(anchor_tree) = parse_tree(lang, cf.content.as_str()) {
            let anchor_bytes = cf.content.as_bytes();
            if !is_function_body_fragment(anchor_tree.root_node()) {
                let mut g = HashSet::new();
                collect_file_globals(anchor_tree.root_node(), anchor_bytes, &mut g);
                built.globals = g.into_iter().map(str::to_string).collect();
            }
            collect_all_function_scopes(anchor_tree.root_node(), anchor_bytes, &mut built.functions);
            built.functions.sort_unstable_by_key(|f| (f.start_row, f.end_row));
        }
        std::sync::Arc::new(built)
    }))
}

fn highlight_from_tree(
    lang: SupportedLang,
    code: &str,
    tree: &Tree,
    masked_qualifiers: &[MaskedQualifier],
    anchor_source: Option<&str>,
    cached_anchor: Option<&CachedFile>,
    anchor_start_line: Option<usize>,
) -> Vec<HighlightSpan> {
    let bytes = code.as_bytes();
    let cached_scope_holder = if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        cached_anchor.map(|cf| get_or_build_anchor_scope(lang, cf))
    } else {
        None
    };

    let mut globals: HashSet<&str> = HashSet::new();
    let mut scope = ScopeContext::default();
    if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        let mut inside_anchor_fn = false;
        if let (Some(full_src), Some(cached_scope)) = (anchor_source, cached_scope_holder.as_ref()) {
            for g in &cached_scope.globals {
                globals.insert(g.as_str());
            }
            if let Some(target_row) = locate_snippet_row_in_source(code, full_src, anchor_start_line) {
                let idx = cached_scope
                    .functions
                    .partition_point(|f| f.start_row <= target_row);
                for f in cached_scope.functions[..idx].iter().rev() {
                    if target_row >= f.start_row && target_row <= f.end_row {
                        for p in &f.params {
                            scope.params.insert(p.as_str());
                        }
                        for l in &f.locals {
                            scope.locals.insert(l.as_str());
                        }
                        inside_anchor_fn = true;
                        break;
                    }
                    if f.end_row < target_row {
                        break;
                    }
                }
            }
        } else if let Some(full_src) = anchor_source {
            if let Some(anchor_tree) = parse_tree(lang, full_src) {
                let anchor_bytes = full_src.as_bytes();
                if !is_function_body_fragment(anchor_tree.root_node()) {
                    collect_file_globals(anchor_tree.root_node(), anchor_bytes, &mut globals);
                }
                if let Some(target_row) =
                    locate_snippet_row_in_source(code, full_src, anchor_start_line)
                {
                    if let Some(fn_node) =
                        find_enclosing_function(anchor_tree.root_node(), target_row)
                    {
                        collect_function_scopes(
                            fn_node,
                            anchor_bytes,
                            &mut scope.params,
                            &mut scope.locals,
                        );
                        inside_anchor_fn = true;
                    }
                }
            }
        }

        let is_fragment = inside_anchor_fn || is_function_body_fragment(tree.root_node());
        if is_fragment {
            collect_top_level_decls(tree.root_node(), bytes, &mut scope.locals);
        } else {
            collect_file_globals(tree.root_node(), bytes, &mut globals);
        }
        if tree.root_node().has_error() {
            collect_error_fallback_params(tree.root_node(), bytes, &mut scope.params);
        }
    }

    let (bare_asm_blocks, inline_asm_strings) = if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        scan_c_inline_asm_regions(code)
    } else {
        (Vec::new(), Vec::new())
    };

    let mut spans = Vec::with_capacity(code.len() / 6);
    collect_spans(
        tree.root_node(),
        lang,
        bytes,
        &globals,
        &mut scope,
        &bare_asm_blocks,
        &inline_asm_strings,
        &mut spans,
    );
    for &(s_start, s_end) in &inline_asm_strings {
        emit_inline_asm_string_spans(bytes, s_start, s_end, &mut spans);
    }
    for block in &bare_asm_blocks {
        spans.push(HighlightSpan::plain(
            block.body_open_brace,
            block.body_open_brace + 1,
            "operator",
        ));
        emit_bare_asm_spans(
            bytes,
            block.body_open_brace + 1,
            block.body_close_brace,
            &globals,
            &scope.params,
            &mut spans,
        );
        spans.push(HighlightSpan::plain(
            block.body_close_brace,
            block.body_close_brace + 1,
            "operator",
        ));
    }
    for mq in masked_qualifiers {
        let (kind, role) = match mq.kind {
            MaskedQualifierKind::MacroQualifier => ("preproc", Some("symbol")),
            MaskedQualifierKind::CompilerKeyword => ("keyword", None),
        };
        spans.push(HighlightSpan::with_role(mq.start_byte, mq.end_byte, kind, role));
    }
    spans.sort_by_key(|s| (s.start_byte, s.end_byte));

    // Deduplicate overlapping spans (keep outer/first)
    let mut cleaned: Vec<HighlightSpan> = Vec::with_capacity(spans.len());
    let mut last_end = 0;
    for span in spans {
        if span.start_byte >= last_end && span.end_byte > span.start_byte {
            last_end = span.end_byte;
            cleaned.push(span);
        }
    }
    cleaned
}

fn is_function_body_fragment(root: Node) -> bool {
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        match child.kind() {
            "if_statement"
            | "for_statement"
            | "while_statement"
            | "do_statement"
            | "switch_statement"
            | "return_statement"
            | "expression_statement"
            | "break_statement"
            | "continue_statement"
            | "goto_statement"
            | "compound_statement"
            | "labeled_statement" => return true,
            "preproc_if" | "preproc_ifdef" | "preproc_ifndef" | "preproc_else" | "preproc_elif"
                if is_function_body_fragment(child) => {
                    return true;
                }
            _ => {}
        }
    }
    false
}

fn locate_snippet_row_in_source(
    snippet: &str,
    full_src: &str,
    anchor_start_line: Option<usize>,
) -> Option<usize> {
    if let Some(line1) = anchor_start_line {
        if line1 >= 1 {
            return Some(line1 - 1);
        }
    }
    let probes: Vec<&str> = snippet
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("//")
                && !l.starts_with("/*")
                && !l.starts_with('*')
                && *l != "{"
                && *l != "}"
        })
        .take(6)
        .collect();
    if probes.is_empty() {
        return None;
    }
    for probe in &probes {
        if let Some(idx) = full_src.lines().position(|l| l.trim() == *probe) {
            return Some(idx);
        }
    }
    None
}

fn find_enclosing_function(node: Node, target_row: usize) -> Option<Node> {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        let start = child.start_position().row;
        let end = child.end_position().row;
        if target_row < start || target_row > end {
            continue;
        }
        if child.kind() == "function_definition" {
            return Some(child);
        }
        if matches!(
            child.kind(),
            "preproc_if"
                | "preproc_ifdef"
                | "preproc_ifndef"
                | "preproc_else"
                | "preproc_elif"
                | "linkage_specification"
                | "namespace_definition"
                | "declaration_list"
        ) {
            if let Some(found) = find_enclosing_function(child, target_row) {
                return Some(found);
            }
        }
    }
    None
}

fn collect_top_level_decls<'a>(root: Node<'_>, source: &'a [u8], out: &mut HashSet<&'a str>) {
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        match child.kind() {
            "declaration" => collect_decl_names(child, source, out),
            "preproc_if" | "preproc_ifdef" | "preproc_ifndef" | "preproc_else" | "preproc_elif" => {
                collect_top_level_decls(child, source, out);
            }
            _ => {}
        }
    }
}

fn extract_declarator_ident<'a>(mut node: Node<'_>, source: &'a [u8]) -> Option<&'a str> {
    loop {
        match node.kind() {
            "identifier" | "field_identifier" => return node.utf8_text(source).ok(),
            "function_declarator" => return None,
            "init_declarator"
            | "pointer_declarator"
            | "array_declarator"
            | "parenthesized_declarator"
            | "reference_declarator" => {
                node = node.child_by_field_name("declarator")?;
            }
            _ => {
                {
                    let d = node.child_by_field_name("declarator")?;
                    node = d;
                }
            }
        }
    }
}

fn collect_decl_names<'a>(decl: Node<'_>, source: &'a [u8], out: &mut HashSet<&'a str>) {
    let mut cursor = decl.walk();
    for child in decl.children_by_field_name("declarator", &mut cursor) {
        if let Some(name) = extract_declarator_ident(child, source) {
            out.insert(name);
        }
    }
}

fn collect_error_fallback_params<'a>(
    node: Node<'_>,
    source: &'a [u8],
    params: &mut HashSet<&'a str>,
) {
    if node.kind() == "parameter_declaration" {
        collect_decl_names(node, source, params);
        return;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_error_fallback_params(child, source, params);
    }
}

fn collect_file_globals<'a>(root: Node<'_>, source: &'a [u8], globals: &mut HashSet<&'a str>) {
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        match child.kind() {
            "declaration" => collect_decl_names(child, source, globals),
            "preproc_if" | "preproc_ifdef" | "preproc_ifndef" | "preproc_else" | "preproc_elif" => {
                collect_file_globals(child, source, globals);
            }
            _ => {}
        }
    }
}

fn collect_function_scopes<'a>(
    fn_node: Node<'_>,
    source: &'a [u8],
    params: &mut HashSet<&'a str>,
    locals: &mut HashSet<&'a str>,
) {
    // 1. Collect parameter names from parameter_list
    fn walk_params<'a>(node: Node<'_>, source: &'a [u8], params: &mut HashSet<&'a str>) {
        if node.kind() == "parameter_declaration" {
            collect_decl_names(node, source, params);
            return;
        }
        let mut c = node.walk();
        for ch in node.children(&mut c) {
            walk_params(ch, source, params);
        }
    }
    if let Some(decl) = fn_node.child_by_field_name("declarator") {
        walk_params(decl, source, params);
    }

    // 2. Collect local variable names inside function body
    fn walk_locals<'a>(node: Node<'_>, source: &'a [u8], locals: &mut HashSet<&'a str>) {
        if node.kind() == "declaration" {
            collect_decl_names(node, source, locals);
        }
        let mut c = node.walk();
        for ch in node.children(&mut c) {
            walk_locals(ch, source, locals);
        }
    }
    if let Some(body) = fn_node.child_by_field_name("body") {
        walk_locals(body, source, locals);
    }
}

fn is_c_operator_or_punct(text: &str) -> bool {
    matches!(
        text,
        "(" | ")"
            | "["
            | "]"
            | "{"
            | "}"
            | ";"
            | ","
            | "."
            | "->"
            | "::"
            | "="
            | "=="
            | "!="
            | "<"
            | ">"
            | "<="
            | ">="
            | "+"
            | "-"
            | "*"
            | "/"
            | "%"
            | "&"
            | "&&"
            | "|"
            | "||"
            | "^"
            | "~"
            | "!"
            | "?"
            | ":"
            | "<<"
            | ">>"
            | "+="
            | "-="
            | "*="
            | "/="
            | "%="
            | "&="
            | "|="
            | "^="
            | "<<="
            | ">>="
            | "++"
            | "--"
            | "..."
    )
}

#[inline]
fn is_upper_macro_name(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
    {
        return false;
    }
    if bytes[0].is_ascii_uppercase() {
        return bytes.len() >= 3;
    }
    if bytes.starts_with(b"__") {
        return bytes.len() >= 3 && bytes[2].is_ascii_uppercase();
    }
    bytes[0] == b'_' && bytes.len() >= 4 && bytes[1].is_ascii_uppercase()
}

fn is_embedded_global_name(text: &str) -> bool {
    text.len() >= 3
        && text.starts_with("g_")
        && text.as_bytes()[2].is_ascii_alphanumeric()
}

fn is_inside_bare_asm_body(node: Node, bare_blocks: &[BareAsmBlock]) -> bool {
    if bare_blocks.is_empty() {
        return false;
    }
    let ns = node.start_byte();
    let ne = node.end_byte();
    let idx = bare_blocks.partition_point(|b| b.body_open_brace <= ns);
    if idx == 0 {
        return false;
    }
    let b = &bare_blocks[idx - 1];
    ns >= b.body_open_brace && ne <= b.body_close_brace + 1
}

fn is_inside_inline_asm_string(node: Node, inline_asm_strings: &[(usize, usize)]) -> bool {
    if inline_asm_strings.is_empty() {
        return false;
    }
    let ns = node.start_byte();
    let ne = node.end_byte();
    let idx = inline_asm_strings.partition_point(|&(s, _)| s <= ns);
    if idx == 0 {
        return false;
    }
    let &(s, e) = &inline_asm_strings[idx - 1];
    ns >= s && ne <= e
}

#[allow(clippy::too_many_arguments)]
fn collect_spans<'a>(
    node: Node<'a>,
    lang: SupportedLang,
    source: &'a [u8],
    globals: &HashSet<&'a str>,
    scope: &mut ScopeContext<'a>,
    bare_blocks: &[BareAsmBlock],
    inline_asm_strings: &[(usize, usize)],
    out: &mut Vec<HighlightSpan>,
) {
    let kind = node.kind();

    // Skip Tree-sitter nodes wholly contained inside a Keil/MSVC bare-brace inline-asm `{ ... }` body
    // or a GCC/CMSIS/IAR inline-asm template string (emitted directly after traversal).
    if matches!(lang, SupportedLang::C | SupportedLang::Cpp)
        && (is_inside_bare_asm_body(node, bare_blocks)
            || is_inside_inline_asm_string(node, inline_asm_strings))
    {
        return;
    }

    // Lex opaque C/C++ `#define` macro bodies (`preproc_arg`) into full pp-token spans with
    // authoritative navigation roles (`number`, `symbol`) so macro literals & references get
    // real syntax colors, Ctrl+Hover numeric/macro peek, Ctrl+Click, and Shift+F12.
    if matches!(lang, SupportedLang::C | SupportedLang::Cpp) && kind == "preproc_arg" {
        let mut macro_params = HashSet::new();
        if let Some(parent) = node.parent() {
            if parent.kind() == "preproc_function_def" {
                if let Some(params_node) = parent.child_by_field_name("parameters") {
                    let mut pcur = params_node.walk();
                    for ch in params_node.children(&mut pcur) {
                        if ch.kind() == "identifier" {
                            if let Ok(name) = ch.utf8_text(source) {
                                macro_params.insert(name);
                            }
                        }
                    }
                }
            }
        }
        collect_preproc_arg_spans(node, lang, source, globals, &macro_params, out);
        return;
    }

    // Enter function scope for C/C++ parameter & local variable coloring
    if matches!(lang, SupportedLang::C | SupportedLang::Cpp) && kind == "function_definition" {
        let mut fn_scope = ScopeContext::default();
        collect_function_scopes(node, source, &mut fn_scope.params, &mut fn_scope.locals);
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            collect_spans(
                child,
                lang,
                source,
                globals,
                &mut fn_scope,
                bare_blocks,
                inline_asm_strings,
                out,
            );
        }
        return;
    }

    // Atomic/leaf highlight categories
    if let Some((token_kind, role)) = classify_node(node, lang, source, globals, scope) {
        out.push(HighlightSpan::with_role(
            node.start_byte(),
            node.end_byte(),
            token_kind,
            role,
        ));
        // Do not descend into comments or string literals
        if matches!(token_kind, "comment" | "string" | "number") {
            return;
        }
    }

    // Recurse into children unless leaf
    if node.child_count() == 0 {
        // Unnamed keyword, operator, and punctuation literals
        if !node.is_named() {
            if let Ok(text) = node.utf8_text(source) {
                if is_keyword(lang, text) {
                    out.push(HighlightSpan::plain(
                        node.start_byte(),
                        node.end_byte(),
                        "keyword",
                    ));
                } else if !matches!(lang, SupportedLang::Json | SupportedLang::Bash)
                    && is_c_operator_or_punct(text)
                {
                    out.push(HighlightSpan::plain(
                        node.start_byte(),
                        node.end_byte(),
                        "operator",
                    ));
                }
            }
        }
        return;
    }

    // Avoid re-traversing already classified simple leaf wrappers
    if matches!(
        kind,
        "comment"
            | "line_comment"
            | "block_comment"
            | "string_literal"
            | "string"
            | "raw_string_literal"
            | "char_literal"
    ) {
        return;
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_spans(
            child,
            lang,
            source,
            globals,
            scope,
            bare_blocks,
            inline_asm_strings,
            out,
        );
    }
}

/// Core C/C++ language primitive keywords (never defined in any header file).
fn is_c_language_primitive(text: &str) -> bool {
    matches!(
        text,
        "void"
            | "char"
            | "short"
            | "int"
            | "long"
            | "float"
            | "double"
            | "unsigned"
            | "signed"
            | "_Bool"
            | "char8_t"
            | "char16_t"
            | "char32_t"
            | "wchar_t"
    )
}

fn is_c_builtin_type(text: &str) -> bool {
    matches!(
        text,
        "bool"
            | "_Bool"
            | "char"
            | "short"
            | "int"
            | "long"
            | "float"
            | "double"
            | "unsigned"
            | "signed"
            | "size_t"
            | "ssize_t"
            | "ptrdiff_t"
            | "intptr_t"
            | "uintptr_t"
            | "wchar_t"
            | "char8_t"
            | "char16_t"
            | "char32_t"
            | "uint8_t"
            | "uint16_t"
            | "uint32_t"
            | "uint64_t"
            | "int8_t"
            | "int16_t"
            | "int32_t"
            | "int64_t"
            | "uint_least8_t"
            | "uint_least16_t"
            | "uint_least32_t"
            | "uint_least64_t"
            | "int_least8_t"
            | "int_least16_t"
            | "int_least32_t"
            | "int_least64_t"
            | "uint_fast8_t"
            | "uint_fast16_t"
            | "uint_fast32_t"
            | "uint_fast64_t"
            | "int_fast8_t"
            | "int_fast16_t"
            | "int_fast32_t"
            | "int_fast64_t"
            | "u8"
            | "u16"
            | "u32"
            | "u64"
            | "i8"
            | "i16"
            | "i32"
            | "i64"
            | "usize"
            | "isize"
            | "f32"
            | "f64"
            | "str"
    )
}

fn is_inside_parameter_declaration(mut node: Node) -> bool {
    while let Some(p) = node.parent() {
        match p.kind() {
            "parameter_declaration" => return true,
            "compound_statement" | "function_definition" | "translation_unit" => return false,
            _ => node = p,
        }
    }
    false
}

fn classify_node<'a>(
    node: Node<'a>,
    lang: SupportedLang,
    source: &'a [u8],
    globals: &HashSet<&'a str>,
    scope: &ScopeContext<'a>,
) -> Option<(&'static str, Option<&'static str>)> {
    let kind = node.kind();
    let sym_role = if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
        Some("symbol")
    } else {
        None
    };
    match kind {
        "comment" | "line_comment" | "block_comment" => Some(("comment", None)),
        "string_literal" | "string" | "raw_string_literal" | "char_literal" | "system_lib_string" => {
            let is_include_path = matches!(lang, SupportedLang::C | SupportedLang::Cpp)
                && matches!(kind, "string_literal" | "system_lib_string")
                && node.parent().is_some_and(|p| {
                    p.kind() == "preproc_include" && p.child_by_field_name("path") == Some(node)
                });
            Some(("string", if is_include_path { Some("include") } else { None }))
        }
        "number_literal" | "integer_literal" | "float_literal" | "integer" | "float" | "number" => {
            Some(("number", Some("number")))
        }
        "primitive_type" => {
            if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
                let text = node.utf8_text(source).unwrap_or("");
                if text == "void" {
                    return Some(("keyword", None));
                }
                if is_c_language_primitive(text) {
                    return Some(("builtin-type", None));
                }
                // Standard header typedefs (`uint32_t`, `size_t`, `bool`, etc.) are navigable symbols in Route B
                return Some(("builtin-type", Some("symbol")));
            }
            Some(("builtin-type", None))
        }
        "sized_type_specifier" => Some(("builtin-type", None)),
        "type_identifier" => {
            if let Ok(text) = node.utf8_text(source) {
                if matches!(lang, SupportedLang::C | SupportedLang::Cpp) && is_keyword(lang, text) {
                    return Some(("keyword", None));
                }
                if is_c_language_primitive(text) {
                    return Some(("builtin-type", None));
                }
                if is_c_builtin_type(text) {
                    return Some(("builtin-type", sym_role));
                }
                if matches!(lang, SupportedLang::C | SupportedLang::Cpp)
                    && is_upper_macro_name(text)
                {
                    return Some(("preproc", Some("symbol")));
                }
            }
            Some(("type", sym_role))
        }
        "preproc_include" | "preproc_def" | "preproc_ifdef" | "preproc_ifndef" | "preproc_if"
        | "preproc_else" | "preproc_endif" | "preproc_directive" | "#include" | "#define"
        | "#ifdef" | "#ifndef" | "#if" | "#endif" | "#else" | "#pragma" => {
            if node.child_count() == 0 {
                Some(("preproc", None))
            } else {
                None
            }
        }
        "field_identifier" | "property_identifier" => Some(("property", sym_role)),
        "true" | "false" | "null" | "none" | "boolean" => Some(("keyword", None)),
        "identifier" => {
            if let Some(parent) = node.parent() {
                match parent.kind() {
                    "call_expression" | "function_declarator" | "function_item"
                    | "function_definition" | "call" => {
                        if parent.child_by_field_name("function") == Some(node)
                            || parent.child_by_field_name("declarator") == Some(node)
                            || parent.child_by_field_name("name") == Some(node)
                        {
                            return Some(("function", sym_role));
                        }
                    }
                    "preproc_def" | "preproc_function_def" | "preproc_ifdef" | "preproc_ifndef" => {
                        if parent.child_by_field_name("name") == Some(node) {
                            return Some(("preproc", Some("symbol")));
                        }
                    }
                    "preproc_params" => {
                        return Some(("parameter", None));
                    }
                    "gnu_asm_output_operand" | "gnu_asm_input_operand" => {
                        if parent.child_by_field_name("symbol") == Some(node) {
                            // Symbolic operand alias (`: [pm] "=&r"(var)`) is NOT a C symbol
                            return Some(("preproc", None));
                        }
                    }
                    "gnu_asm_goto_list" => {
                        return Some(("function", Some("symbol")));
                    }
                    "enumerator" => {
                        if parent.child_by_field_name("name") == Some(node) {
                            return Some(("preproc", Some("symbol")));
                        }
                    }
                    "ERROR" => {
                        // Recover function name highlight in Keil `__asm void PendSV_Handler(void) { ... }`
                        if let Ok(text) = node.utf8_text(source) {
                            if !is_keyword(lang, text) && !is_upper_macro_name(text) {
                                let rest = &source[node.end_byte()..];
                                let next_non_ws =
                                    rest.iter().find(|&&b| !b.is_ascii_whitespace()).copied();
                                if next_non_ws == Some(b'(') {
                                    return Some(("function", sym_role));
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            if let Ok(text) = node.utf8_text(source) {
                if is_keyword(lang, text) {
                    return Some(("keyword", None));
                }
                if matches!(lang, SupportedLang::C | SupportedLang::Cpp) {
                    if is_c_language_primitive(text) {
                        return Some(("builtin-type", None));
                    }
                    // Built-in / stdint primitive types vs user-defined structs/classes/typedefs
                    if is_c_builtin_type(text) {
                        return Some(("builtin-type", Some("symbol")));
                    }
                    if text.ends_with("_t") || text.ends_with("_TypeDef") {
                        return Some(("type", Some("symbol")));
                    }
                    // Consistent UPPER_SNAKE_CASE macro/constant coloring in C/C++ (including __INT32_TYPE__, __IO, _WIN32)
                    if is_upper_macro_name(text) {
                        return Some(("preproc", Some("symbol")));
                    }
                    // Scheme B semantic variable coloring: parameter > local > global > variable
                    if is_inside_parameter_declaration(node) || scope.params.contains(text) {
                        return Some(("parameter", Some("symbol")));
                    }
                    if scope.locals.contains(text) {
                        return Some(("variable", Some("symbol")));
                    }
                    if globals.contains(text) || is_embedded_global_name(text) {
                        return Some(("global", Some("symbol")));
                    }
                    return Some(("variable", Some("symbol")));
                }
                if matches!(lang, SupportedLang::Rust | SupportedLang::Python) {
                    return Some(("variable", None));
                }
            }
            None
        }
        _ => None,
    }
}

fn next_non_ws_byte(bytes: &[u8]) -> Option<u8> {
    bytes.iter().find(|&&b| !b.is_ascii_whitespace()).copied()
}

/// Lexes an opaque Tree-sitter C/C++ `preproc_arg` leaf (the RHS of `#define`) into non-overlapping,
/// ascending UTF-8 byte spans following C11/C++ preprocessing token rules (`pp-tokens`), reusing
/// the exact same C/C++ semantic classifier and authoritative navigation roles (`symbol`/`number`).
fn collect_preproc_arg_spans<'a>(
    node: Node<'a>,
    lang: SupportedLang,
    source: &'a [u8],
    globals: &HashSet<&'a str>,
    macro_params: &HashSet<&'a str>,
    out: &mut Vec<HighlightSpan>,
) {
    let base = node.start_byte();
    let end = node.end_byte();
    if end <= base || end > source.len() {
        return;
    }
    let slice = &source[base..end];
    let text = match std::str::from_utf8(slice) {
        Ok(s) => s,
        Err(_) => return,
    };
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let b = bytes[i];

        // 1. Whitespace
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }

        // 2. Line continuation backslash `\`
        if b == b'\\' {
            out.push(HighlightSpan::plain(base + i, base + i + 1, "preproc"));
            i += 1;
            continue;
        }

        // 3. Line comment `// ...`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            let start = i;
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(HighlightSpan::plain(base + start, base + i, "comment"));
            continue;
        }

        // 4. Block comment `/* ... */`
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            out.push(HighlightSpan::plain(base + start, base + i, "comment"));
            continue;
        }

        // 5. String or char literal (including optional C/C++ encoding prefix `u8`/`u`/`U`/`L`)
        let str_prefix_len = if b == b'"' || b == b'\'' {
            Some(0usize)
        } else if b == b'u'
            && i + 2 < len
            && bytes[i + 1] == b'8'
            && (bytes[i + 2] == b'"' || bytes[i + 2] == b'\'')
        {
            Some(2usize)
        } else if matches!(b, b'L' | b'u' | b'U')
            && i + 1 < len
            && (bytes[i + 1] == b'"' || bytes[i + 1] == b'\'')
        {
            Some(1usize)
        } else {
            None
        };
        if let Some(plen) = str_prefix_len {
            let start = i;
            let quote = bytes[i + plen];
            i += plen + 1;
            while i < len {
                let ch = bytes[i];
                if ch == b'\\' && i + 1 < len {
                    i += 2;
                    continue;
                }
                i += 1;
                if ch == quote || ch == b'\n' {
                    break;
                }
            }
            out.push(HighlightSpan::plain(base + start, base + i, "string"));
            continue;
        }

        // 6. Numeric literal (hex, binary, octal, decimal, float, with suffixes like `UL`, `ULL`, `f`)
        if b.is_ascii_digit() || (b == b'.' && i + 1 < len && bytes[i + 1].is_ascii_digit()) {
            let start = i;
            if b == b'0' && i + 1 < len && matches!(bytes[i + 1], b'x' | b'X') {
                i += 2;
                while i < len {
                    let is_hex_sep = bytes[i] == b'\''
                        && i + 1 < len
                        && bytes[i + 1].is_ascii_hexdigit();
                    if bytes[i].is_ascii_hexdigit() || bytes[i] == b'_' || is_hex_sep {
                        i += 1;
                    } else {
                        break;
                    }
                }
                if i < len && bytes[i] == b'.' && (i + 1 >= len || bytes[i + 1] != b'.') {
                    i += 1;
                    while i < len && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
                        i += 1;
                    }
                }
                if i < len && matches!(bytes[i], b'p' | b'P') {
                    i += 1;
                    if i < len && matches!(bytes[i], b'+' | b'-') {
                        i += 1;
                    }
                    while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                        i += 1;
                    }
                }
            } else if b == b'0' && i + 1 < len && matches!(bytes[i + 1], b'b' | b'B') {
                i += 2;
                while i < len {
                    let is_bin_sep =
                        bytes[i] == b'\'' && i + 1 < len && matches!(bytes[i + 1], b'0' | b'1');
                    if matches!(bytes[i], b'0' | b'1' | b'_') || is_bin_sep {
                        i += 1;
                    } else {
                        break;
                    }
                }
            } else {
                while i < len {
                    let is_dec_sep =
                        bytes[i] == b'\'' && i + 1 < len && bytes[i + 1].is_ascii_digit();
                    if bytes[i].is_ascii_digit() || bytes[i] == b'_' || is_dec_sep {
                        i += 1;
                    } else {
                        break;
                    }
                }
                if i < len && bytes[i] == b'.' && (i + 1 >= len || bytes[i + 1] != b'.') {
                    i += 1;
                    while i < len {
                        let is_frac_sep =
                            bytes[i] == b'\'' && i + 1 < len && bytes[i + 1].is_ascii_digit();
                        if bytes[i].is_ascii_digit() || bytes[i] == b'_' || is_frac_sep {
                            i += 1;
                        } else {
                            break;
                        }
                    }
                }
                if i < len && matches!(bytes[i], b'e' | b'E') {
                    let exp_start = i;
                    i += 1;
                    if i < len && matches!(bytes[i], b'+' | b'-') {
                        i += 1;
                    }
                    let dig_start = i;
                    while i < len && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                        i += 1;
                    }
                    if i == dig_start {
                        i = exp_start;
                    }
                }
            }
            // Integer / float literal suffixes (`U`, `UL`, `ULL`, `L`, `LL`, `f`, `F`, `z`, `uz`)
            while i < len && bytes[i].is_ascii_alphanumeric() {
                i += 1;
            }
            out.push(HighlightSpan::with_role(
                base + start,
                base + i,
                "number",
                Some("number"),
            ));
            continue;
        }

        // 7. Identifier (reusing exact C/C++ semantic classifier + macro parameter awareness)
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let ident = &text[start..i];
            let (tok_kind, role) = if macro_params.contains(ident) {
                ("parameter", None)
            } else if ident == "void" || is_keyword(lang, ident) {
                ("keyword", None)
            } else if is_c_language_primitive(ident) {
                ("builtin-type", None)
            } else if is_c_builtin_type(ident) {
                ("builtin-type", Some("symbol"))
            } else if ident.ends_with("_t") || ident.ends_with("_TypeDef") {
                ("type", Some("symbol"))
            } else if is_upper_macro_name(ident) {
                ("preproc", Some("symbol"))
            } else if next_non_ws_byte(&bytes[i..]) == Some(b'(') {
                ("function", Some("symbol"))
            } else if globals.contains(ident) || is_embedded_global_name(ident) {
                ("global", Some("symbol"))
            } else {
                ("variable", Some("symbol"))
            };
            out.push(HighlightSpan::with_role(
                base + start,
                base + i,
                tok_kind,
                role,
            ));
            continue;
        }

        // 8. Preprocessor `#` / `##` operators
        if b == b'#' {
            let start = i;
            i += if i + 1 < len && bytes[i + 1] == b'#' { 2 } else { 1 };
            out.push(HighlightSpan::plain(base + start, base + i, "preproc"));
            continue;
        }

        // 9. Multi-char & single-char C/C++ operators and punctuation
        if b.is_ascii_punctuation() {
            let start = i;
            let step = if i + 2 < len
                && matches!(&bytes[i..i + 3], b"<<=" | b">>=" | b"...")
            {
                3
            } else if i + 1 < len
                && matches!(
                    &bytes[i..i + 2],
                    b"<<"
                        | b">>"
                        | b"<="
                        | b">="
                        | b"=="
                        | b"!="
                        | b"&&"
                        | b"||"
                        | b"->"
                        | b"++"
                        | b"--"
                        | b"+="
                        | b"-="
                        | b"*="
                        | b"/="
                        | b"%="
                        | b"&="
                        | b"|="
                        | b"^="
                        | b"::"
                )
            {
                2
            } else {
                1
            };
            i += step;
            out.push(HighlightSpan::plain(base + start, base + i, "operator"));
            continue;
        }

        // 10. Any non-ASCII UTF-8 character (advance by full code point width)
        let ch_len = text[i..].chars().next().map_or(1, char::len_utf8);
        i += ch_len;
    }
}

#[inline]
fn is_keyword(lang: SupportedLang, text: &str) -> bool {
    match lang {
        SupportedLang::C | SupportedLang::Cpp => matches!(
            text,
            "void"
                | "if"
                | "else"
                | "for"
                | "while"
                | "do"
                | "switch"
                | "case"
                | "default"
                | "break"
                | "continue"
                | "return"
                | "goto"
                | "struct"
                | "union"
                | "enum"
                | "typedef"
                | "const"
                | "volatile"
                | "static"
                | "extern"
                | "inline"
                | "register"
                | "auto"
                | "sizeof"
                | "restrict"
                | "class"
                | "namespace"
                | "template"
                | "typename"
                | "public"
                | "private"
                | "protected"
                | "virtual"
                | "override"
                | "constexpr"
                | "nullptr"
                | "true"
                | "false"
                | "new"
                | "delete"
                | "using"
                | "try"
                | "catch"
                | "throw"
                | "asm"
                | "typeof"
                | "alignas"
                | "alignof"
                | "static_assert"
                | "thread_local"
                | "noexcept"
                | "decltype"
                | "_Alignas"
                | "_Alignof"
                | "_Static_assert"
                | "_Atomic"
                | "_Noreturn"
                | "_Thread_local"
                | "__attribute__"
                | "__attribute"
                | "__packed"
                | "__weak"
                | "__inline"
                | "__inline__"
                | "__forceinline"
                | "__asm"
                | "__asm__"
                | "__volatile"
                | "__volatile__"
                | "__const__"
                | "__restrict"
                | "__restrict__"
                | "__typeof"
                | "__typeof__"
                | "__alignof"
                | "__alignof__"
                | "__extension__"
                | "__declspec"
                | "__noreturn"
                | "__align"
        ),
        SupportedLang::Rust => matches!(
            text,
            "fn" | "let"
                | "mut"
                | "const"
                | "static"
                | "struct"
                | "enum"
                | "impl"
                | "trait"
                | "for"
                | "in"
                | "while"
                | "loop"
                | "if"
                | "else"
                | "match"
                | "return"
                | "break"
                | "continue"
                | "pub"
                | "use"
                | "mod"
                | "crate"
                | "super"
                | "self"
                | "Self"
                | "as"
                | "where"
                | "async"
                | "await"
                | "move"
                | "unsafe"
                | "type"
                | "ref"
                | "true"
                | "false"
        ),
        SupportedLang::Python => matches!(
            text,
            "def"
                | "class"
                | "if"
                | "elif"
                | "else"
                | "for"
                | "while"
                | "in"
                | "return"
                | "yield"
                | "import"
                | "from"
                | "as"
                | "try"
                | "except"
                | "finally"
                | "raise"
                | "with"
                | "lambda"
                | "pass"
                | "break"
                | "continue"
                | "and"
                | "or"
                | "not"
                | "is"
                | "None"
                | "True"
                | "False"
                | "async"
                | "await"
        ),
        SupportedLang::Bash => matches!(
            text,
            "if" | "then"
                | "else"
                | "elif"
                | "fi"
                | "for"
                | "while"
                | "do"
                | "done"
                | "case"
                | "esac"
                | "in"
                | "function"
                | "export"
                | "local"
                | "return"
                | "exit"
        ),
        SupportedLang::Json => matches!(text, "true" | "false" | "null"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlights_embedded_c_code() {
        let code = r#"
// UART init
typedef struct {
    uint32_t baudrate;
    uint16_t flags;
} UartConfig_t;

volatile uint32_t g_uart_errors = 0;

void UART_Init(UartConfig_t *cfg) {
    uint32_t local_mask = 0x1C200;
    if (cfg->baudrate == local_mask) {
        g_uart_errors++;
        return;
    }
}
"#;
        let spans = highlight_code("c", code);
        assert!(!spans.is_empty());
        assert!(spans.iter().any(|s| s.kind == "comment"));
        assert!(spans.iter().any(|s| s.kind == "keyword"));
        assert!(spans.iter().any(|s| s.kind == "type"));
        assert!(spans.iter().any(|s| s.kind == "number"));
        assert!(spans.iter().any(|s| s.kind == "function"));
        assert!(spans.iter().any(|s| s.kind == "operator"));

        let kind_of = |needle: &str| {
            let start = code.rfind(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };
        assert_eq!(kind_of("cfg"), Some("parameter"));
        assert_eq!(kind_of("local_mask"), Some("variable"));
        assert_eq!(kind_of("g_uart_errors"), Some("global"));
    }

    #[test]
    fn tolerates_truncated_c_snippet_without_panic() {
        let broken = "void foo(uint32_t a {\n  if (a == 0xFF) {\n";
        let spans = highlight_code("c", broken);
        assert!(spans.iter().any(|s| s.kind == "number"));
    }

    #[test]
    fn distinguishes_foc_params_locals_macros_and_globals() {
        let code = r#"
void FOC_StepCurrentLoop(MotorState_t *motor, const FocMotorConfig_t *cfg) {
    uint16_t ccr_abc[3] = { 2100U, 2100U, 2100U };
    uint32_t reg_snapshot = 0x000000A1U;
    if (motor->vbus_mv > VBUS_LIMIT_MV) {
        FOC_ApplyFaultPolicy(motor, FAULT_OVER_VOLTAGE);
        g_tim1_bdtr_shadow &= ~reg_snapshot;
    }
#ifdef FOC_ENABLE_FIELD_WEAKENING
    (void)cfg->pole_pairs;
    (void)ccr_abc;
#endif
}
"#;
        let spans = highlight_code("c", code);
        let kind_of = |needle: &str| {
            let start = code.rfind(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };
        assert_eq!(kind_of("motor"), Some("parameter"));
        assert_eq!(kind_of("cfg"), Some("parameter"));
        assert_eq!(kind_of("reg_snapshot"), Some("variable"));
        assert_eq!(kind_of("ccr_abc"), Some("variable"));
        assert_eq!(kind_of("VBUS_LIMIT_MV"), Some("preproc"));
        assert_eq!(kind_of("FAULT_OVER_VOLTAGE"), Some("preproc"));
        assert_eq!(kind_of("FOC_ENABLE_FIELD_WEAKENING"), Some("preproc"));
        assert_eq!(kind_of("g_tim1_bdtr_shadow"), Some("global"));
        assert_eq!(kind_of("pole_pairs"), Some("property"));
        assert_eq!(kind_of("void"), Some("keyword"));
        assert_eq!(kind_of("uint32_t"), Some("builtin-type"));
        assert_eq!(kind_of("MotorState_t"), Some("type"));
        assert_eq!(kind_of("FocMotorConfig_t"), Some("type"));
    }

    #[test]
    fn highlights_embedded_compiler_extension_keywords_as_keyword() {
        let code = r#"
typedef struct __attribute__((packed)) {
    uint8_t node_id;
    int16_t iq_ma;
} CanTelemetryFrame_t;

__weak __inline void HAL_Tick(void) {
    __asm__ __volatile__("nop");
}

#ifdef __INT32_TYPE__
typedef __INT32_TYPE__ int32_t;
#endif
"#;
        let spans = highlight_code("c", code);
        let kind_of = |needle: &str| {
            let start = code.rfind(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };
        assert_eq!(kind_of("__attribute__"), Some("keyword"));
        assert_eq!(kind_of("__weak"), Some("keyword"));
        assert_eq!(kind_of("__inline"), Some("keyword"));
        assert_eq!(kind_of("__asm__"), Some("keyword"));
        assert_eq!(kind_of("__volatile__"), Some("keyword"));
        assert_eq!(kind_of("__INT32_TYPE__"), Some("preproc"));
        assert_eq!(kind_of("int32_t"), Some("builtin-type"));
        assert_eq!(kind_of("CanTelemetryFrame_t"), Some("type"));
        assert_ne!(kind_of("packed"), Some("type"));
    }

    #[test]
    fn region_fragment_never_miscolors_locals_as_globals_and_inherits_anchor_scopes() {
        let full_file = r#"
volatile uint32_t g_tim1_bdtr_shadow = 0;

uint8_t FOC_ComputeSvpwmSector(int32_t v_alpha, int32_t v_beta, uint16_t *ccr_abc) {
    const int32_t sqrt3_q10 = 1774;
    int32_t u1 = v_beta;
    int32_t u2 = ((sqrt3_q10 * v_alpha) >> 10);
    if (u1 > 0) {
        g_tim1_bdtr_shadow |= 1U;
    }
    ccr_abc[0] = (uint16_t)u2;
    return 1U;
}
"#;
        // Drifted region excerpt (1773 instead of 1774, no function header)
        let region_snippet = r#"const int32_t sqrt3_q10 = 1773;
int32_t u1 = v_beta;
int32_t u2 = ((sqrt3_q10 * v_alpha) >> 10);
if (u1 > 0) {
    g_tim1_bdtr_shadow |= 1U;
}
ccr_abc[0] = (uint16_t)u2;
return 1U;"#;

        // 1. Even WITHOUT anchor file, function-body fragment treats sqrt3_q10/u1 as local variable, NOT global
        let standalone = highlight_code("c", region_snippet);
        let standalone_kind = |needle: &str| {
            let start = region_snippet.rfind(needle).unwrap();
            standalone
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };
        assert_eq!(standalone_kind("sqrt3_q10"), Some("variable"));
        assert_eq!(standalone_kind("u1"), Some("variable"));
        assert_eq!(standalone_kind("g_tim1_bdtr_shadow"), Some("global"));

        // 2. WITH anchor file, region excerpt also inherits real enclosing function params & file globals
        let anchored = highlight_code_with_anchor("c", region_snippet, Some(full_file), None);
        let anchored_kind = |needle: &str| {
            let start = region_snippet.rfind(needle).unwrap();
            anchored
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };
        assert_eq!(anchored_kind("sqrt3_q10"), Some("variable"));
        assert_eq!(anchored_kind("v_alpha"), Some("parameter"));
        assert_eq!(anchored_kind("v_beta"), Some("parameter"));
        assert_eq!(anchored_kind("ccr_abc"), Some("parameter"));
        assert_eq!(anchored_kind("g_tim1_bdtr_shadow"), Some("global"));
    }

    #[test]
    fn highlights_multi_dialect_c_inline_assembly() {
        let code = r#"
static inline uint32_t FOC_EnterCritical(uint32_t *out_rbit, uint32_t raw_val) {
    uint32_t primask = 0U;
    __asm__ __volatile__(
        "mrs %[pm], primask\n\t"
        "cpsid i\n\t"
        "rbit %[rev], %[in]\n\t"
        : [pm] "=&r"(primask), [rev] "=r"(*out_rbit)
        : [in] "r"(raw_val)
        : "memory", "cc"
    );
    __ASM volatile("dsb 0xF" ::: "memory");
    asm("isb");
    return primask;
}

__asm void PendSV_Handler(void) {
    PRESERVE8
    MRS   r0, psp
    STMDB r0!, {r4-r11}
    BL    FOC_StepCurrentLoop
    BX    lr
}
"#;
        let spans = highlight_code("c", code);
        let kind_of_first = |needle: &str| {
            let start = code.find(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };
        let kind_of_last = |needle: &str| {
            let start = code.rfind(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| s.kind.as_str())
        };

        // GCC extended inline asm template sub-tokens
        assert_eq!(kind_of_first("mrs"), Some("keyword"));
        assert_eq!(kind_of_first("%[pm]"), Some("preproc"));
        assert_eq!(kind_of_first("primask"), Some("variable")); // decl is first; check template register below
        let reg_pos = code.find(", primask").unwrap() + 2;
        assert_eq!(
            spans
                .iter()
                .find(|s| s.start_byte == reg_pos && s.end_byte == reg_pos + 7)
                .map(|s| s.kind.as_str()),
            Some("parameter")
        );
        assert_eq!(kind_of_first("cpsid"), Some("keyword"));
        let rbit_pos = code.find("\"rbit ").unwrap() + 1;
        assert_eq!(
            spans
                .iter()
                .find(|s| s.start_byte == rbit_pos && s.end_byte == rbit_pos + 4)
                .map(|s| s.kind.as_str()),
            Some("keyword")
        );
        assert_eq!(kind_of_first("\\n"), Some("operator"));
        // Symbolic operand label [pm] matches %[pm] preproc color + C variables kept native
        let sym_pm = code.rfind("[pm]").unwrap() + 1;
        assert_eq!(
            spans
                .iter()
                .find(|s| s.start_byte == sym_pm && s.end_byte == sym_pm + 2)
                .map(|s| s.kind.as_str()),
            Some("preproc")
        );
        assert_eq!(kind_of_last("raw_val"), Some("parameter"));
        assert_eq!(kind_of_last("out_rbit"), Some("parameter"));
        // CMSIS __ASM & IAR asm("...")
        assert_eq!(kind_of_first("dsb"), Some("keyword"));
        assert_eq!(kind_of_first("0xF"), Some("number"));
        assert_eq!(kind_of_first("isb"), Some("keyword"));
        // Keil ARMCC v5 bare-brace __asm function
        assert_eq!(kind_of_first("PendSV_Handler"), Some("function"));
        assert_eq!(kind_of_first("PRESERVE8"), Some("preproc"));
        assert_eq!(kind_of_first("MRS"), Some("keyword"));
        assert_eq!(kind_of_first("psp"), Some("parameter"));
        assert_eq!(kind_of_first("STMDB"), Some("keyword"));
        assert_eq!(kind_of_first("BL"), Some("keyword"));
        assert_eq!(kind_of_first("FOC_StepCurrentLoop"), Some("function"));
        assert_eq!(kind_of_first("BX"), Some("keyword"));
        assert_eq!(kind_of_last("lr"), Some("parameter"));

        // Authoritative AST/lexer navigation roles (`role`):
        let role_of_at = |start: usize, len: usize| {
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + len)
                .and_then(|s| s.role.as_deref())
        };
        assert_eq!(role_of_at(sym_pm, 2), None, "[pm] operand alias must NOT be navigable");
        assert_eq!(role_of_at(reg_pos, 7), None, "ASM register `primask` must NOT be navigable");
        assert_eq!(role_of_at(code.find("uint32_t").unwrap(), 8), Some("symbol"));
        assert_eq!(role_of_at(code.find("FOC_StepCurrentLoop").unwrap(), 19), Some("symbol"));
        assert_eq!(role_of_at(code.find("0xF").unwrap(), 3), Some("number"));
        assert_eq!(role_of_at(code.find("PendSV_Handler").unwrap(), 14), Some("symbol"));
        assert_eq!(role_of_at(code.find("PRESERVE8").unwrap(), 9), None);

        // `#include` header path emits `role: Some("include")` and language primitives like `int` emit `None`
        let hdr_code = "#include \"board_config.h\"\n#include <stdint.h>\nint x = 42;\n";
        let hdr_spans = highlight_code("c", hdr_code);
        let find_role = |needle: &str| {
            let start = hdr_code.find(needle).unwrap();
            hdr_spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .and_then(|s| s.role.as_deref())
        };
        assert_eq!(find_role("\"board_config.h\""), Some("include"));
        assert_eq!(find_role("<stdint.h>"), Some("include"));
        assert_eq!(find_role("int"), None);
        assert_eq!(find_role("x"), Some("symbol"));
        assert_eq!(find_role("42"), Some("number"));
    }

    #[test]
    fn highlights_and_assigns_roles_inside_c_define_macro_bodies() {
        let code = r#"#include <stdint.h>

#define SPD_FPGA_BASE            (0x60010000UL)
#define SPD_CNT_GATE_DEFAULT_MS  (1000U)   /* 默认 1.0s */
#define SPD_STAT_SEQ_MASK        (0x0000FFFFUL)
#define SPD_STAT_VALID_BIT       (1UL << 16)
#define SPD_REG_CTRL             (*(volatile uint32_t *)(SPD_FPGA_BASE + 0x08U))
#define SPD_BIT(n)               (1UL << (n))
"#;
        let spans = highlight_code("c", code);

        // Verify strict non-overlapping ascending order
        for pair in spans.windows(2) {
            assert!(
                pair[0].start_byte < pair[0].end_byte && pair[0].end_byte <= pair[1].start_byte,
                "overlapping/unsorted spans: {:?} vs {:?}",
                pair[0],
                pair[1]
            );
        }

        let span_of = |needle: &str| {
            let start = code.find(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| (s.kind.as_str(), s.role.as_deref()))
        };

        // Numeric literals inside `#define` bodies MUST be `number` with `role: Some("number")`
        assert_eq!(span_of("0x60010000UL"), Some(("number", Some("number"))));
        assert_eq!(span_of("1000U"), Some(("number", Some("number"))));
        assert_eq!(span_of("0x0000FFFFUL"), Some(("number", Some("number"))));
        assert_eq!(span_of("1UL"), Some(("number", Some("number"))));
        assert_eq!(span_of("16"), Some(("number", Some("number"))));
        assert_eq!(span_of("0x08U"), Some(("number", Some("number"))));

        // Operators, keywords, types, and referenced macros inside `#define` bodies
        assert_eq!(span_of("<<"), Some(("operator", None)));
        assert_eq!(span_of("volatile"), Some(("keyword", None)));
        assert_eq!(span_of("uint32_t"), Some(("builtin-type", Some("symbol"))));
        let ref_base_pos = code.rfind("SPD_FPGA_BASE").unwrap();
        let ref_base = spans
            .iter()
            .find(|s| s.start_byte == ref_base_pos && s.end_byte == ref_base_pos + 13)
            .map(|s| (s.kind.as_str(), s.role.as_deref()));
        assert_eq!(ref_base, Some(("preproc", Some("symbol"))));

        // Function-like macro formal parameter `n` is `parameter` with `role: None` (both in params & body)
        let def_bit_line = code.find("#define SPD_BIT(n)").unwrap();
        let param_n_pos = def_bit_line + code[def_bit_line..].find("(n)").unwrap() + 1;
        let body_n_pos = code.rfind("(n)").unwrap() + 1;
        for pos in [param_n_pos, body_n_pos] {
            let sp = spans
                .iter()
                .find(|s| s.start_byte == pos && s.end_byte == pos + 1)
                .map(|s| (s.kind.as_str(), s.role.as_deref()));
            assert_eq!(sp, Some(("parameter", None)));
        }
    }

    #[test]
    fn highlights_cmsis_io_struct_fields_without_misparsing_types_or_field_names() {
        let code = r#"typedef struct
{
  __IO uint32_t MODER;
  __I  uint32_t IDR;
  __O  uint32_t BSRR;
  __IO uint32_t AFR[2];
} GPIO_TypeDef;
"#;
        let spans = highlight_code("c", code);
        for pair in spans.windows(2) {
            assert!(
                pair[0].start_byte < pair[0].end_byte && pair[0].end_byte <= pair[1].start_byte,
                "overlapping/unsorted spans: {:?} vs {:?}",
                pair[0],
                pair[1]
            );
        }

        let span_of = |needle: &str| {
            let start = code.find(needle).unwrap();
            spans
                .iter()
                .find(|s| s.start_byte == start && s.end_byte == start + needle.len())
                .map(|s| (s.kind.as_str(), s.role.as_deref()))
        };

        // CMSIS qualifiers stay navigable macros; `uint32_t` stays builtin-type; register names are fields!
        assert_eq!(span_of("__IO"), Some(("preproc", Some("symbol"))));
        let pos_i = code.find("__I ").unwrap();
        assert_eq!(
            spans
                .iter()
                .find(|s| s.start_byte == pos_i && s.end_byte == pos_i + 3)
                .map(|s| (s.kind.as_str(), s.role.as_deref())),
            Some(("preproc", Some("symbol")))
        );
        let pos_o = code.find("__O ").unwrap();
        assert_eq!(
            spans
                .iter()
                .find(|s| s.start_byte == pos_o && s.end_byte == pos_o + 3)
                .map(|s| (s.kind.as_str(), s.role.as_deref())),
            Some(("preproc", Some("symbol")))
        );
        assert_eq!(span_of("uint32_t"), Some(("builtin-type", Some("symbol"))));
        assert_eq!(span_of("MODER"), Some(("property", Some("symbol"))));
        assert_eq!(span_of("IDR"), Some(("property", Some("symbol"))));
        assert_eq!(span_of("BSRR"), Some(("property", Some("symbol"))));
        assert_eq!(span_of("AFR"), Some(("property", Some("symbol"))));
        assert_eq!(span_of("GPIO_TypeDef"), Some(("type", Some("symbol"))));
    }
}
