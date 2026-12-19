use crate::{
    cache::{get_or_load_file, scan_project_files, CachedFile},
    clangd::LspDefinitionInfo,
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

fn scan_cached(
    cf: &CachedFile,
    rel: &str,
    name: &str,
    positions: Option<&BTreeSet<(usize, usize)>>,
    out: &mut Vec<Reference>,
) {
    let text = cf.content.as_str();
    if !text.contains(name) {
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
            if positions.is_none()
                && !node.kind().ends_with("identifier")
                && node.kind() != "preproc_arg"
            {
                continue;
            }
            if node.kind() == "preproc_arg"
                && macro_literal_at(&text[node.byte_range()], offset + i - node.start_byte())
            {
                continue;
            }
            let is_def = declaration(node);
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
    let mut out = Vec::new();
    if !valid_symbol(name) {
        return out;
    }
    let Ok(base) = root.canonicalize() else {
        return out;
    };
    let mut files = BTreeMap::<_, BTreeSet<_>>::new();
    for location in locations {
        if let Ok(path) = Path::new(&location.file_path).canonicalize() {
            if path.starts_with(&base) {
                files
                    .entry(path)
                    .or_default()
                    .insert((location.line, location.col));
            }
        }
    }
    for (path, positions) in files {
        let rel = path
            .strip_prefix(&base)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        if let Some(cf) = get_or_load_file(&path) {
            scan_cached(&cf, &rel, name, Some(&positions), &mut out);
        }
    }
    if !out.is_empty() {
        return out;
    }
    let Ok(project) = project.canonicalize() else {
        return out;
    };
    if !project.starts_with(&base) {
        return out;
    }
    let scanned = scan_project_files(&project, usize::MAX);
    for cf in scanned.ref_files.iter() {
        if let Ok(rel) = cf.path.strip_prefix(&base) {
            scan_cached(
                cf,
                &rel.to_string_lossy().replace('\\', "/"),
                name,
                None,
                &mut out,
            );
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
}
