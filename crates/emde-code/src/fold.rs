use crate::{with_parser, SupportedLang};
use serde::{Deserialize, Serialize};
use tree_sitter::Node;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FoldRange {
    /// 0-based start line
    pub start_line: usize,
    /// 0-based end line
    pub end_line: usize,
    pub kind: String,
}

#[inline]
fn is_foldable_kind(kind: &str) -> bool {
    matches!(
        kind,
        "compound_statement"
            | "function_definition"
            | "function_item"
            | "struct_specifier"
            | "struct_item"
            | "enum_specifier"
            | "enum_item"
            | "impl_item"
            | "class_specifier"
            | "class_definition"
            | "block"
            | "object"
            | "array"
            | "initializer_list"
            | "comment"
            | "block_comment"
    )
}

/// Extract multi-line foldable ranges from an already-parsed Tree-sitter AST root.
pub fn extract_folds_from_tree(root: Node) -> Vec<FoldRange> {
    let mut folds = Vec::new();
    walk_folds(root, &mut folds);
    folds.sort_by_key(|f| (f.start_line, f.end_line));
    folds.dedup_by_key(|f| f.start_line);
    folds
}

/// Extract multi-line foldable ranges using Tree-sitter AST.
pub fn get_code_folds(language: &str, code: &str) -> Vec<FoldRange> {
    if !code.contains('\n') {
        return Vec::new();
    }
    let Some(lang) = SupportedLang::from_alias(language) else {
        return Vec::new();
    };
    let Some(tree) = with_parser(lang, |parser| parser.parse(code, None)).flatten() else {
        return Vec::new();
    };
    extract_folds_from_tree(tree.root_node())
}

fn walk_folds(node: Node, out: &mut Vec<FoldRange>) {
    let start_line = node.start_position().row;
    let end_line = node.end_position().row;
    // Prune single-line subtrees: no child can span multiple lines.
    if end_line <= start_line {
        return;
    }

    let kind = node.kind();
    if is_foldable_kind(kind) {
        out.push(FoldRange {
            start_line,
            end_line,
            kind: kind.to_string(),
        });
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_folds(child, out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_c_struct_and_function_folds() {
        let code = r#"struct Packet {
    uint8_t head;
    uint16_t len;
};

void send_packet(void) {
    int a = 1;
    if (a) {
        a++;
    }
}
"#;
        let folds = get_code_folds("c", code);
        assert!(folds.iter().any(|f| f.start_line == 0 && f.end_line == 3));
        assert!(folds.iter().any(|f| f.start_line == 5 && f.end_line == 10));
    }
}
