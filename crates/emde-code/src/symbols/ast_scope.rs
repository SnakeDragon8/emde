use super::{
    extract_declarator_ident, is_function_declarator, node_line_range, node_text,
    symbol_kind_for_target, symbol_name_and_kind,
};
use crate::{with_parser, SupportedLang};
use tree_sitter::Node;

/// Convert a 1-based UTF-16 code-unit column (frontend CodeMirror / LSP convention) on
/// `line_1based` into a 0-based UTF-8 byte column required by Tree-sitter `Point`.
pub(super) fn utf16_col1_to_utf8_byte_col0(
    source: &str,
    line_1based: usize,
    utf16_col_1based: usize,
) -> usize {
    let target_u16 = utf16_col_1based.saturating_sub(1);
    let Some(line_str) = source.lines().nth(line_1based.saturating_sub(1)) else {
        return target_u16;
    };
    let mut u16_acc = 0usize;
    for (byte_idx, ch) in line_str.char_indices() {
        if u16_acc >= target_u16 {
            return byte_idx;
        }
        u16_acc += ch.len_utf16();
    }
    line_str.len()
}

/// Locate the deepest AST node covering 0-based `(row, utf8_byte_col)`.
fn node_at_byte_point<'a>(root: Node<'a>, row0: usize, byte_col0: usize) -> Option<Node<'a>> {
    let pt = tree_sitter::Point {
        row: row0,
        column: byte_col0,
    };
    root.descendant_for_point_range(pt, pt)
}

/// Enrich a single-line LSP (`clangd`) definition location using Tree-sitter AST:
/// - Expands `typedef struct { ... } Name;` / `struct Name { ... };` / `enum` / `union` definitions
///   from their single token line (e.g. `} FocMotorConfig_t;`) to the FULL multi-line block `(start_line, end_line)`.
/// - Identifies struct/union member lines (`field_declaration`) as `kind = "field"` with `name = "StructName.field"`,
///   keeping single-line highlighting while auto-linking the Struct Layout tab to that exact struct & field.
pub fn enrich_definition_span(
    language: &str,
    source: &str,
    symbol_name: &str,
    line_1based: usize,
    col_1based_hint: Option<usize>,
) -> (String, String, usize, usize) {
    let default = (
        symbol_name.to_string(),
        "symbol".to_string(),
        line_1based,
        line_1based,
    );
    let lang = SupportedLang::from_alias(language).unwrap_or(SupportedLang::C);
    let Some(tree) = with_parser(lang, |parser| parser.parse(source, None)).flatten() else {
        return default;
    };
    let bytes = source.as_bytes();
    let line_str = source.lines().nth(line_1based.saturating_sub(1)).unwrap_or("");
    let byte_col0 = match col_1based_hint {
        Some(utf16_col_1based) => utf16_col1_to_utf8_byte_col0(source, line_1based, utf16_col_1based),
        None => line_str.find(symbol_name).unwrap_or(0),
    };

    let Some(mut cur) = node_at_byte_point(tree.root_node(), line_1based.saturating_sub(1), byte_col0) else {
        return default;
    };

    loop {
        match cur.kind() {
            "parameter_declaration" => {
                return (
                    symbol_name.to_string(),
                    "parameter".to_string(),
                    line_1based,
                    line_1based,
                );
            }
            "enumerator" => {
                return (
                    symbol_name.to_string(),
                    "enum_value".to_string(),
                    line_1based,
                    line_1based,
                );
            }
            "declaration" => {
                let is_fn_proto = cur
                    .child_by_field_name("declarator")
                    .is_some_and(is_function_declarator);
                if is_fn_proto {
                    return (
                        symbol_name.to_string(),
                        "declaration".to_string(),
                        line_1based,
                        line_1based,
                    );
                }
                let is_top = cur.parent().is_some_and(|p| {
                    matches!(p.kind(), "translation_unit" | "preproc_if" | "preproc_ifdef" | "preproc_else")
                });
                return (
                    symbol_name.to_string(),
                    if is_top { "variable" } else { "local" }.to_string(),
                    line_1based,
                    line_1based,
                );
            }
            "field_declaration" => {
                // Member line inside a struct/union -> keep single-line highlight + attach enclosing struct name!
                let mut parent = cur.parent();
                let mut struct_name: Option<String> = None;
                while let Some(p) = parent {
                    if p.kind() == "struct_specifier" || p.kind() == "union_specifier" {
                        struct_name = p
                            .parent()
                            .filter(|gp| gp.kind() == "type_definition")
                            .and_then(|gp| gp.child_by_field_name("declarator"))
                            .and_then(|d| extract_declarator_ident(d, bytes))
                            .or_else(|| p.child_by_field_name("name").map(|n| node_text(n, bytes)))
                            .map(|s| s.to_string());
                        break;
                    }
                    parent = p.parent();
                }
                let full_name = match struct_name {
                    Some(st) if !st.is_empty() => format!("{st}.{symbol_name}"),
                    _ => symbol_name.to_string(),
                };
                return (full_name, "field".to_string(), line_1based, line_1based);
            }
            "type_definition" => {
                if let Some(kind) = symbol_kind_for_target(cur, bytes, symbol_name) {
                    let (s, e) = node_line_range(cur);
                    return (symbol_name.to_string(), kind.to_string(), s, e);
                }
                if let Some((name, kind)) = symbol_name_and_kind(cur, bytes) {
                    let (s, e) = node_line_range(cur);
                    return (name.to_string(), kind.to_string(), s, e);
                }
            }
            "struct_specifier" | "union_specifier" | "enum_specifier" => {
                if cur.child_by_field_name("body").is_some() {
                    if let Some(p) = cur.parent() {
                        if p.kind() == "type_definition" {
                            if let Some((name, kind)) = symbol_name_and_kind(p, bytes) {
                                let (s, e) = node_line_range(p);
                                return (name.to_string(), kind.to_string(), s, e);
                            }
                        }
                    }
                    if let Some((name, kind)) = symbol_name_and_kind(cur, bytes) {
                        let (s, e) = node_line_range(cur);
                        return (name.to_string(), kind.to_string(), s, e);
                    }
                }
            }
            "preproc_def" | "preproc_function_def" => {
                let (s, e) = node_line_range(cur);
                return (symbol_name.to_string(), "macro".to_string(), s, e);
            }
            "function_definition" => {
                return (
                    symbol_name.to_string(),
                    "function".to_string(),
                    line_1based,
                    line_1based,
                );
            }
            _ => {}
        }
        let Some(p) = cur.parent() else { break };
        cur = p;
    }

    default
}

pub(super) fn is_builtin_c_type(ty: &str) -> bool {
    matches!(
        ty,
        "void"
            | "bool"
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
            | "uintptr_t"
            | "intptr_t"
            | "uint8_t"
            | "uint16_t"
            | "uint32_t"
            | "uint64_t"
            | "int8_t"
            | "int16_t"
            | "int32_t"
            | "int64_t"
            | "const"
            | "static"
            | "volatile"
            | "extern"
            | "register"
            | "struct"
            | "enum"
            | "union"
    )
}

/// Extract the clean type identifier from a C/C++ `declaration` or `parameter_declaration` AST node.
fn extract_ast_type_name(decl_node: Node, source: &[u8]) -> Option<String> {
    let type_node = decl_node.child_by_field_name("type")?;
    match type_node.kind() {
        "type_identifier" | "primitive_type" | "sized_type_specifier" => {
            let txt = node_text(type_node, source).trim();
            if txt.is_empty() {
                None
            } else {
                Some(txt.to_string())
            }
        }
        "struct_specifier" | "union_specifier" | "enum_specifier" => {
            type_node
                .child_by_field_name("name")
                .map(|n| node_text(n, source).trim().to_string())
                .filter(|s| !s.is_empty())
        }
        _ => None,
    }
}

/// Check if a `declaration` / `parameter_declaration` declares `target_name` (handles multiple declarators,
/// pointers, arrays, and initializers cleanly via AST).
fn decl_declares_name(decl_node: Node, source: &[u8], target_name: &str) -> bool {
    let mut cur = decl_node.walk();
    for child in decl_node.children(&mut cur) {
        if matches!(
            child.kind(),
            "identifier"
                | "init_declarator"
                | "pointer_declarator"
                | "array_declarator"
                | "parenthesized_declarator"
                | "function_declarator"
        )
            && extract_declarator_ident(child, source) == Some(target_name) {
                return true;
            }
    }
    false
}

#[derive(Debug, Clone)]
pub(crate) struct LocalDeclInfo {
    pub(crate) name: String,
    pub(crate) line_1based: usize,
    pub(crate) type_name: Option<String>,
    pub(crate) signature: String,
    pub(crate) kind: &'static str, // "parameter" | "local"
}

/// Walk enclosing lexical scopes (compound blocks -> for loops -> function parameters) from `cursor_node`
/// upward to find the true AST declaration of `var_name`. Coordinates are 0-based `(row, utf8_byte_col)`.
pub(super) fn find_local_decl_in_scope(
    root: Node,
    source: &[u8],
    var_name: &str,
    cursor_row0: Option<usize>,
    cursor_byte_col0: Option<usize>,
) -> Option<LocalDeclInfo> {
    let cursor_row = cursor_row0;
    let start_node = match (cursor_row0, cursor_byte_col0) {
        (Some(row), Some(col)) => node_at_byte_point(root, row, col),
        _ => None,
    };

    // Walk up enclosing blocks & function definition from cursor
    let mut scope_opt = start_node;
    while let Some(scope) = scope_opt {
        match scope.kind() {
            "compound_statement" | "for_statement" => {
                // Scan statements in reverse order so the nearest prior declaration (shadowing) wins
                let mut cur = scope.walk();
                let children: Vec<Node> = scope.children(&mut cur).collect();
                for child in children.into_iter().rev() {
                    if child.kind() == "declaration" {
                        let decl_row = child.start_position().row;
                        if let Some(cr) = cursor_row {
                            if decl_row > cr {
                                continue;
                            }
                        }
                        if decl_declares_name(child, source, var_name) {
                            return Some(LocalDeclInfo {
                                name: var_name.to_string(),
                                line_1based: decl_row + 1,
                                type_name: extract_ast_type_name(child, source),
                                signature: node_text(child, source)
                                    .lines()
                                    .next()
                                    .unwrap_or("")
                                    .trim()
                                    .to_string(),
                                kind: "local",
                            });
                        }
                    }
                }
            }
            "function_definition" => {
                if let Some(fdecl) = scope.child_by_field_name("declarator") {
                    if let Some(found) = find_param_in_function_declarator(fdecl, source, var_name) {
                        return Some(found);
                    }
                }
                // Stop climbing once we leave the enclosing function body
                break;
            }
            _ => {}
        }
        scope_opt = scope.parent();
    }

    // Fallback when cursor position wasn't provided: inspect real AST declarations/parameters in the snippet
    if start_node.is_none() {
        return find_first_ast_decl(root, source, var_name);
    }

    None
}

fn find_param_in_function_declarator(
    node: Node,
    source: &[u8],
    var_name: &str,
) -> Option<LocalDeclInfo> {
    if node.kind() == "parameter_declaration" && decl_declares_name(node, source, var_name) {
        return Some(LocalDeclInfo {
            name: var_name.to_string(),
            line_1based: node.start_position().row + 1,
            type_name: extract_ast_type_name(node, source),
            signature: node_text(node, source).trim().to_string(),
            kind: "parameter",
        });
    }
    let mut cur = node.walk();
    for child in node.children(&mut cur) {
        if let Some(found) = find_param_in_function_declarator(child, source, var_name) {
            return Some(found);
        }
    }
    None
}

fn is_top_level_extern_decl(node: Node, source: &[u8]) -> bool {
    if node.kind() != "declaration" {
        return false;
    }
    let is_top = node.parent().is_some_and(|p| {
        matches!(
            p.kind(),
            "translation_unit" | "preproc_if" | "preproc_ifdef" | "preproc_else"
        )
    });
    if !is_top {
        return false;
    }
    let mut cur = node.walk();
    let mut has_extern = false;
    let mut has_init = false;
    for ch in node.children(&mut cur) {
        if ch.kind() == "storage_class_specifier" && node_text(ch, source).trim() == "extern" {
            has_extern = true;
        } else if ch.kind() == "init_declarator" {
            has_init = true;
        }
    }
    has_extern && !has_init
}

fn find_first_ast_decl(node: Node, source: &[u8], var_name: &str) -> Option<LocalDeclInfo> {
    if matches!(node.kind(), "declaration" | "parameter_declaration")
        && !is_top_level_extern_decl(node, source)
        && decl_declares_name(node, source, var_name)
    {
        return Some(LocalDeclInfo {
            name: var_name.to_string(),
            line_1based: node.start_position().row + 1,
            type_name: extract_ast_type_name(node, source),
            signature: node_text(node, source)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string(),
            kind: if node.kind() == "parameter_declaration" {
                "parameter"
            } else {
                "local"
            },
        });
    }
    let mut cur = node.walk();
    for child in node.children(&mut cur) {
        if let Some(found) = find_first_ast_decl(child, source, var_name) {
            return Some(found);
        }
    }
    None
}

/// AST-exact cursor context inside C/C++ code.
pub(crate) struct CursorAstContext {
    /// True ONLY when cursor is on the right-hand `field_identifier` of `expr->field` / `expr.field`.
    pub(crate) is_field_access: bool,
    /// When `is_field_access`, the inferred struct type name of the receiver (if resolvable in local AST).
    pub(crate) receiver_struct_type: Option<String>,
    /// When `is_field_access`, the base receiver identifier (e.g. `Key` in `Key[i].Hold`), used to
    /// resolve file-scope global variable types when the receiver isn't a local/parameter.
    pub(crate) receiver_ident: Option<String>,
    /// True if cursor is directly inside a local/parameter declaration for `symbol_name`.
    pub(crate) local_decl: Option<LocalDeclInfo>,
}

/// Infer the non-builtin C/C++ type name of a file-scope global variable declaration
/// (e.g. `volatile Key_t Key[4];` or `extern volatile Key_t Key[4];` -> `Some("Key_t")`).
pub(crate) fn find_file_scope_var_type(
    source: &str,
    lang_alias: &str,
    var_name: &str,
) -> Option<String> {
    if !source.contains(var_name) {
        return None;
    }
    let lang = SupportedLang::from_alias(lang_alias).unwrap_or(SupportedLang::C);
    let tree = with_parser(lang, |parser| parser.parse(source, None)).flatten()?;
    let bytes = source.as_bytes();

    fn walk_top(node: Node, bytes: &[u8], var_name: &str) -> Option<String> {
        match node.kind() {
            "declaration" => {
                if decl_declares_name(node, bytes, var_name) {
                    return extract_ast_type_name(node, bytes)
                        .filter(|t| !is_builtin_c_type(t.as_str()));
                }
                None
            }
            "translation_unit"
            | "preproc_ifdef"
            | "preproc_if"
            | "preproc_else"
            | "preproc_elif"
            | "linkage_specification"
            | "namespace_definition"
            | "declaration_list" => {
                let mut cur = node.walk();
                for ch in node.children(&mut cur) {
                    if let Some(ty) = walk_top(ch, bytes, var_name) {
                        return Some(ty);
                    }
                }
                None
            }
            _ => None,
        }
    }

    walk_top(tree.root_node(), bytes, var_name)
}

pub(crate) fn inspect_cursor_ast_context(
    code: &str,
    lang_alias: &str,
    symbol_name: &str,
    cursor_line: Option<usize>,
    cursor_col: Option<usize>,
) -> Option<CursorAstContext> {
    let lang = SupportedLang::from_alias(lang_alias).unwrap_or(SupportedLang::C);
    let tree = with_parser(lang, |parser| parser.parse(code, None)).flatten()?;
    let root = tree.root_node();
    let bytes = code.as_bytes();

    let mut is_field_access = false;
    let mut receiver_struct_type: Option<String> = None;
    let mut receiver_ident: Option<String> = None;

    let cursor_row0 = cursor_line.map(|l| l.saturating_sub(1));
    let cursor_byte_col0 = match (cursor_line, cursor_col) {
        (Some(l), Some(c)) => Some(utf16_col1_to_utf8_byte_col0(code, l, c)),
        _ => None,
    };

    if let (Some(row0), Some(byte_col0)) = (cursor_row0, cursor_byte_col0) {
        if let Some(node) = node_at_byte_point(root, row0, byte_col0) {
            // Check if cursor is on `field_identifier` inside `field_expression` (`a->field` / `a.field`)
            // OR directly on a struct/union member declaration (`uint16_t raw_angle;`).
            if node.kind() == "field_identifier" {
                if let Some(parent) = node.parent() {
                    if parent.kind() == "field_expression" {
                        is_field_access = true;
                        if let Some(arg) = parent.child_by_field_name("argument") {
                            let recv_ident = extract_receiver_base_ident(arg, bytes);
                            if let Some(recv) = recv_ident {
                                if let Some(decl) = find_local_decl_in_scope(
                                    root,
                                    bytes,
                                    &recv,
                                    Some(row0),
                                    Some(byte_col0),
                                ) {
                                    receiver_struct_type = decl
                                        .type_name
                                        .filter(|t| !is_builtin_c_type(t.as_str()));
                                }
                                receiver_ident = Some(recv);
                            }
                        }
                    } else {
                        let mut anc = Some(parent);
                        let mut in_field_decl = false;
                        while let Some(a) = anc {
                            if a.kind() == "field_declaration" {
                                in_field_decl = true;
                            } else if in_field_decl
                                && matches!(a.kind(), "struct_specifier" | "union_specifier")
                            {
                                is_field_access = true;
                                receiver_struct_type = a
                                    .child_by_field_name("name")
                                    .map(|n| node_text(n, bytes).to_string())
                                    .or_else(|| {
                                        let td = a.parent()?;
                                        if td.kind() == "type_definition" {
                                            let decl = td.child_by_field_name("declarator")?;
                                            extract_declarator_ident(decl, bytes).map(String::from)
                                        } else {
                                            None
                                        }
                                    });
                                break;
                            }
                            anc = a.parent();
                        }
                    }
                }
            }
        }
    }

    // If no cursor position was provided (e.g. inline code lookup), still detect `recv->field` in snippet AST
    if cursor_line.is_none() {
        if let Some(ty) = infer_receiver_struct_type_ast(root, bytes, symbol_name) {
            is_field_access = true;
            receiver_struct_type = Some(ty);
        }
    }

    let local_decl = if is_field_access {
        None
    } else {
        find_local_decl_in_scope(root, bytes, symbol_name, cursor_row0, cursor_byte_col0)
    };

    Some(CursorAstContext {
        is_field_access,
        receiver_struct_type,
        receiver_ident,
        local_decl,
    })
}

fn extract_receiver_base_ident(node: Node, source: &[u8]) -> Option<String> {
    match node.kind() {
        "identifier" => Some(node_text(node, source).to_string()),
        "parenthesized_expression" => {
            let mut cur = node.walk();
            for ch in node.children(&mut cur) {
                if let Some(id) = extract_receiver_base_ident(ch, source) {
                    return Some(id);
                }
            }
            None
        }
        "subscript_expression" | "pointer_expression" => node
            .child_by_field_name("argument")
            .and_then(|a| extract_receiver_base_ident(a, source)),
        _ => None,
    }
}

pub(super) fn infer_receiver_struct_type_ast(root: Node, source: &[u8], field_name: &str) -> Option<String> {
    fn walk_expr(root: Node, node: Node, source: &[u8], field_name: &str) -> Option<String> {
        if node.kind() == "field_expression" {
            if let Some(fld) = node.child_by_field_name("field") {
                if node_text(fld, source) == field_name {
                    if let Some(arg) = node.child_by_field_name("argument") {
                        if let Some(recv) = extract_receiver_base_ident(arg, source) {
                            let row0 = node.start_position().row;
                            let byte_col0 = node.start_position().column;
                            if let Some(decl) = find_local_decl_in_scope(
                                root,
                                source,
                                &recv,
                                Some(row0),
                                Some(byte_col0),
                            ) {
                                if let Some(ty) = decl.type_name {
                                    if !is_builtin_c_type(&ty) {
                                        return Some(ty);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        let mut cur = node.walk();
        for child in node.children(&mut cur) {
            if let Some(found) = walk_expr(root, child, source, field_name) {
                return Some(found);
            }
        }
        None
    }
    walk_expr(root, root, source, field_name)
}
