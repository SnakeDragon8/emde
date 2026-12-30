use crate::c_preprocess::PreparedCSource;
use crate::macros::{eval_c_const_expr, expand_macro_expr, MacroLookup};
use crate::{parse_tree_with_prep, SupportedLang};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use tree_sitter::Node;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AbiSpec {
    pub pointer_bits: u8,     // 32 | 64
    pub endian: String,       // "little" | "big"
    pub pack: Option<usize>,  // None = natural ABI, Some(1) = packed(1), Some(2), Some(4)
}

impl Default for AbiSpec {
    fn default() -> Self {
        Self {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructFieldLayout {
    pub name: String,
    pub type_name: String,
    pub offset: usize,
    pub size: usize,
    pub align: usize,
    pub is_padding: bool,
    pub array_len: Option<usize>,
    pub bit_width: Option<usize>,
    pub bit_offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StructLayout {
    pub name: String,
    pub total_size: usize,
    pub alignment: usize,
    pub padding_bytes: usize,
    pub abi_label: String,
    pub packed_detected: bool,
    pub fields: Vec<StructFieldLayout>,
}

#[derive(Debug, Clone)]
struct ParsedField {
    name: String,
    type_name: String,
    is_pointer: bool,
    array_len: Option<usize>,
    bit_width: Option<usize>,
}

#[derive(Debug, Clone)]
struct ParsedStruct {
    name: String,
    packed: bool,
    pragma_pack: Option<usize>,
    fields: Vec<ParsedField>,
}

fn node_text<'a>(node: Node, src: &'a [u8]) -> &'a str {
    node.utf8_text(src).unwrap_or("")
}

/// Strip C/C++ type qualifiers and CMSIS register qualifiers on whole identifier token
/// boundaries so identifiers like `struct_hdr_t`, `const_cfg_t`, or `GPIO__Input` are never corrupted.
pub(crate) fn strip_c_type_qualifiers(raw: &str) -> String {
    let mut kept = Vec::new();
    for tok in raw.split_whitespace() {
        if matches!(
            tok,
            "const"
                | "volatile"
                | "restrict"
                | "__restrict"
                | "__restrict__"
                | "struct"
                | "union"
                | "enum"
                | "__IO"
                | "__I"
                | "__O"
                | "__IM"
                | "__OM"
                | "__IOM"
                | "__packed"
                | "register"
                | "static"
                | "extern"
        ) {
            continue;
        }
        kept.push(tok);
    }
    kept.join(" ")
}

fn type_size_align(
    type_name: &str,
    is_pointer: bool,
    abi: &AbiSpec,
    known_structs: &HashMap<String, (usize, usize)>,
) -> (usize, usize) {
    let ptr_sz = if abi.pointer_bits >= 64 { 8 } else { 4 };
    if is_pointer {
        return (ptr_sz, ptr_sz);
    }

    let norm = strip_c_type_qualifiers(type_name);

    if let Some(&(sz, al)) = known_structs.get(&norm) {
        return (sz, al);
    }

    match norm.as_str() {
        "bool" | "_Bool" | "char" | "signed char" | "unsigned char" | "int8_t" | "uint8_t"
        | "u8" | "i8" | "BYTE" => (1, 1),
        "short" | "short int" | "signed short" | "unsigned short" | "unsigned short int"
        | "int16_t" | "uint16_t" | "u16" | "i16" | "WORD" => (2, 2),
        "int" | "signed" | "signed int" | "unsigned" | "unsigned int" | "int32_t" | "uint32_t"
        | "u32" | "i32" | "float" | "DWORD" => (4, 4),
        "long" | "signed long" | "unsigned long" | "size_t" | "ssize_t" | "uintptr_t"
        | "intptr_t" | "ptrdiff_t" => (ptr_sz, ptr_sz),
        "long long" | "unsigned long long" | "signed long long" | "int64_t" | "uint64_t"
        | "u64" | "i64" | "double" => (8, 8),
        _ => (4, 4), // Conservative enum / unknown typedef fallback
    }
}

fn parse_array_len<L: MacroLookup + ?Sized>(dim_text: &str, defines: &L) -> Option<usize> {
    let trimmed = dim_text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut visiting = HashSet::new();
    let expanded = expand_macro_expr(trimmed, defines, 0, &mut visiting);
    let v = eval_c_const_expr(&expanded)?;
    if v > 0 && v <= 65536 {
        Some(v as usize)
    } else {
        None
    }
}

fn extract_field_declarator<L: MacroLookup + ?Sized>(
    node: Node,
    src: &[u8],
    defines: &L,
) -> (String, bool, Option<usize>) {
    match node.kind() {
        "field_identifier" | "identifier" | "type_identifier" => {
            (node_text(node, src).to_string(), false, None)
        }
        "pointer_declarator" => {
            let inner = node
                .child_by_field_name("declarator")
                .map(|c| extract_field_declarator(c, src, defines))
                .unwrap_or_else(|| ("ptr".to_string(), true, None));
            (inner.0, true, inner.2)
        }
        "array_declarator" => {
            let inner = node
                .child_by_field_name("declarator")
                .map(|c| extract_field_declarator(c, src, defines))
                .unwrap_or_else(|| ("arr".to_string(), false, None));
            let size_node = node.child_by_field_name("size");
            // Distinguish C99 flexible array member `uint8_t payload[];` (`size_node.is_none()` -> 0)
            // from fixed-length arrays whose constant expression is resolved via macros.
            let len = match size_node {
                None => 0,
                Some(s) => {
                    let raw = node_text(s, src).trim();
                    if raw.is_empty() {
                        0
                    } else {
                        parse_array_len(raw, defines).unwrap_or(1)
                    }
                }
            };
            let combined = Some(if len == 0 { 0 } else { inner.2.unwrap_or(1) * len });
            (inner.0, inner.1, combined)
        }
        "parenthesized_declarator" => {
            let mut cur = node.walk();
            for ch in node.children(&mut cur) {
                if ch.is_named() {
                    return extract_field_declarator(ch, src, defines);
                }
            }
            ("field".to_string(), false, None)
        }
        _ => (node_text(node, src).trim().to_string(), false, None),
    }
}

fn parse_struct_body<L: MacroLookup + ?Sized>(
    body: Node,
    src: &[u8],
    defines: &L,
) -> Vec<ParsedField> {
    let mut fields = Vec::new();
    let mut cur = body.walk();

    for child in body.children(&mut cur) {
        if child.kind() != "field_declaration" {
            continue;
        }
        let type_node = child.child_by_field_name("type");
        let base_type = type_node
            .map(|t| node_text(t, src).trim().to_string())
            .unwrap_or_else(|| "uint32_t".to_string());

        // Check for optional bitfield clause `: N`
        let mut bit_width: Option<usize> = None;
        let mut decl_nodes = Vec::new();
        let mut fc = child.walk();
        for sub in child.children(&mut fc) {
            if sub.kind() == "bitfield_clause" {
                let raw = node_text(sub, src).trim().trim_start_matches(':').trim();
                bit_width = parse_array_len(raw, defines);
            } else if Some(sub) != type_node
                && matches!(
                    sub.kind(),
                    "field_identifier"
                        | "pointer_declarator"
                        | "array_declarator"
                        | "parenthesized_declarator"
                )
            {
                decl_nodes.push(sub);
            }
        }

        for decl in decl_nodes {
            let (name, is_pointer, array_len) = extract_field_declarator(decl, src, defines);
            if !name.is_empty() {
                fields.push(ParsedField {
                    name,
                    type_name: if is_pointer {
                        format!("{base_type}*")
                    } else {
                        base_type.clone()
                    },
                    is_pointer,
                    array_len,
                    bit_width,
                });
            }
        }
    }

    fields
}

fn pragma_pack_push_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"#\s*pragma\s+pack\s*\(\s*(?:push\s*,\s*)?(\d+)\s*\)").unwrap())
}

fn pragma_pack_pop_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"#\s*pragma\s+pack\s*\(\s*(?:pop)?\s*\)").unwrap())
}

/// Precompute `(line_1based, active_pack)` transitions once per file instead of rescanning
/// every line from line 1 for each struct.
fn compute_pragma_pack_timeline(code: &str) -> Vec<(usize, Option<usize>)> {
    if !code.contains("pragma") {
        return Vec::new();
    }
    let push_re = pragma_pack_push_re();
    let pop_re = pragma_pack_pop_re();
    let mut stack: Vec<usize> = Vec::new();
    let mut timeline: Vec<(usize, Option<usize>)> = Vec::new();

    for (idx, line) in code.lines().enumerate() {
        if !line.contains("pragma") {
            continue;
        }
        if let Some(caps) = push_re.captures(line) {
            if let Ok(n) = caps[1].parse::<usize>() {
                stack.push(n.max(1));
                timeline.push((idx + 1, stack.last().copied()));
            }
        } else if pop_re.is_match(line) {
            stack.pop();
            timeline.push((idx + 1, stack.last().copied()));
        }
    }
    timeline
}

fn lookup_pragma_pack(timeline: &[(usize, Option<usize>)], target_line: usize) -> Option<usize> {
    if timeline.is_empty() {
        return None;
    }
    let idx = timeline.partition_point(|(ln, _)| *ln <= target_line);
    if idx == 0 {
        None
    } else {
        timeline[idx - 1].1
    }
}

fn text_has_packed_token(text: &str) -> bool {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|tok| matches!(tok, "packed" | "__packed" | "__packed__"))
}

/// Detect struct-level packing (`__attribute__((packed))`, `__packed`, `[[gnu::packed]]`)
/// strictly on AST qualifier/attribute nodes OUTSIDE the struct body and comments so field
/// names like `is_packed` or comments like `// not packed` never trigger false packing.
fn node_has_packed_attribute(node: Node, body: Node, bytes: &[u8]) -> bool {
    let body_range = body.byte_range();
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.byte_range() == body_range || cur.kind() == "field_declaration_list" || cur.kind() == "comment" {
            continue;
        }
        match cur.kind() {
            "attribute_specifier"
            | "attribute_declaration"
            | "ms_declspec_modifier"
            | "type_qualifier"
            | "storage_class_specifier" => {
                if text_has_packed_token(node_text(cur, bytes)) {
                    return true;
                }
                continue;
            }
            "identifier" | "type_identifier" => {
                // Handle compiler-extension macro tokens like `__packed struct Foo { ... }`
                // that Tree-sitter C may place as a leading identifier/ERROR child.
                if matches!(node_text(cur, bytes), "__packed" | "__packed__") {
                    return true;
                }
                continue;
            }
            _ => {}
        }
        let mut cursor = cur.walk();
        for ch in cur.children(&mut cursor) {
            stack.push(ch);
        }
    }
    false
}

fn has_packed_in_prep(prep: &PreparedCSource<'_>, node: Node, body: Node, bytes: &[u8]) -> bool {
    if prep.has_packed_in_range(node.start_byte(), node.end_byte(), body.byte_range()) {
        return true;
    }
    // Also catch leading `__packed struct Foo { ... };` immediately before `node`
    let ns = node.start_byte();
    prep.masked().iter().any(|m| {
        m.is_packed
            && m.end_byte <= ns
            && bytes[m.end_byte..ns].iter().all(|b| b.is_ascii_whitespace())
    })
}

fn collect_structs<L: MacroLookup + ?Sized>(
    node: Node,
    code: &str,
    prep: &PreparedCSource<'_>,
    pragma_timeline: &[(usize, Option<usize>)],
    defines: &L,
    out: &mut Vec<ParsedStruct>,
) {
    let bytes = code.as_bytes();
    if node.kind() == "type_definition" {
        if let Some(ty) = node.child_by_field_name("type") {
            if ty.kind() == "struct_specifier" {
                if let Some(body) = ty.child_by_field_name("body") {
                    let alias = node
                        .child_by_field_name("declarator")
                        .map(|d| node_text(d, bytes).trim().to_string())
                        .or_else(|| {
                            ty.child_by_field_name("name")
                                .map(|n| node_text(n, bytes).trim().to_string())
                        })
                        .unwrap_or_else(|| "AnonymousStruct".to_string());
                    let packed = node_has_packed_attribute(node, body, bytes)
                        || has_packed_in_prep(prep, node, body, bytes);
                    let pragma_pack = lookup_pragma_pack(pragma_timeline, node.start_position().row + 1);
                    let fields = parse_struct_body(body, bytes, defines);
                    if !fields.is_empty() {
                        out.push(ParsedStruct {
                            name: alias,
                            packed,
                            pragma_pack,
                            fields,
                        });
                    }
                    return;
                }
            }
        }
    } else if node.kind() == "struct_specifier" {
        if let Some(body) = node.child_by_field_name("body") {
            if let Some(name_node) = node.child_by_field_name("name") {
                let packed = node_has_packed_attribute(node, body, bytes)
                    || has_packed_in_prep(prep, node, body, bytes);
                let pragma_pack = lookup_pragma_pack(pragma_timeline, node.start_position().row + 1);
                let fields = parse_struct_body(body, bytes, defines);
                if !fields.is_empty() {
                    out.push(ParsedStruct {
                        name: node_text(name_node, bytes).trim().to_string(),
                        packed,
                        pragma_pack,
                        fields,
                    });
                }
                return;
            }
        }
    }

    let mut cur = node.walk();
    for ch in node.children(&mut cur) {
        collect_structs(ch, code, prep, pragma_timeline, defines, out);
    }
}

fn collect_typedef_aliases(node: Node, bytes: &[u8], out: &mut HashMap<String, String>) {
    if node.kind() == "type_definition" {
        if let (Some(ty), Some(decl)) = (
            node.child_by_field_name("type"),
            node.child_by_field_name("declarator"),
        ) {
            // Skip struct definitions with bodies (handled as struct layouts directly)
            if !(ty.kind() == "struct_specifier" && ty.child_by_field_name("body").is_some()) {
                let target_ty = node_text(ty, bytes).trim().to_string();
                let alias = node_text(decl, bytes)
                    .trim()
                    .trim_start_matches('*')
                    .trim()
                    .to_string();
                let is_ptr = node_text(decl, bytes).contains('*');
                if !alias.is_empty() && !target_ty.is_empty() && alias != target_ty {
                    let resolved = if is_ptr {
                        format!("{target_ty}*")
                    } else {
                        target_ty
                    };
                    out.insert(alias, resolved);
                }
            }
        }
    }
    let mut cur = node.walk();
    for ch in node.children(&mut cur) {
        collect_typedef_aliases(ch, bytes, out);
    }
}

fn resolve_typedef_chain(
    raw_type: &str,
    aliases: &HashMap<String, String>,
) -> (String, bool) {
    let mut cur = strip_c_type_qualifiers(raw_type);
    let mut is_ptr = false;
    for _ in 0..8 {
        let trimmed = cur.trim();
        if let Some(base) = trimmed.strip_suffix('*') {
            is_ptr = true;
            cur = base.trim().to_string();
            continue;
        }
        if let Some(next) = aliases.get(trimmed) {
            cur = strip_c_type_qualifiers(next);
            continue;
        }
        break;
    }
    (cur, is_ptr)
}

/// Compute ABI-accurate memory layouts for all C `struct` definitions in `code`.
pub fn compute_struct_layouts<L: MacroLookup + ?Sized>(
    code: &str,
    abi: &AbiSpec,
    defines: &L,
) -> Vec<StructLayout> {
    compute_struct_layouts_with_known(code, abi, defines, None)
}

/// Compute ABI-accurate memory layouts with optional pre-populated external struct `(size, align)`
/// definitions (e.g. from workspace headers or cross-file Phase 3 `hex` struct bindings).
pub fn compute_struct_layouts_with_known<L: MacroLookup + ?Sized>(
    code: &str,
    abi: &AbiSpec,
    defines: &L,
    external_known: Option<&HashMap<String, (usize, usize)>>,
) -> Vec<StructLayout> {
    if !code.contains("struct") {
        return Vec::new();
    }
    let Some((tree, prep)) = parse_tree_with_prep(SupportedLang::C, code) else {
        return Vec::new();
    };

    let pragma_timeline = compute_pragma_pack_timeline(code);
    let mut typedef_aliases = HashMap::new();
    collect_typedef_aliases(tree.root_node(), code.as_bytes(), &mut typedef_aliases);
    let mut parsed_structs = Vec::new();
    collect_structs(tree.root_node(), code, &prep, &pragma_timeline, defines, &mut parsed_structs);

    let mut known: HashMap<String, (usize, usize)> = external_known.cloned().unwrap_or_default();
    let mut layouts = Vec::new();

    for st in parsed_structs {
        let effective_pack = abi
            .pack
            .or(if st.packed { Some(1) } else { None })
            .or(st.pragma_pack);

        let mut fields_out = Vec::new();
        let mut offset = 0usize;
        let mut max_align = 1usize;
        let mut padding_bytes = 0usize;
        // Bitfield packing cursor: (storage_unit_offset, storage_unit_size, used_bits)
        let mut bf_state: Option<(usize, usize, usize)> = None;

        for f in &st.fields {
            let (resolved_type, alias_is_ptr) = resolve_typedef_chain(&f.type_name, &typedef_aliases);
            let effective_is_ptr = f.is_pointer || alias_is_ptr;
            let (elem_size, nat_align) =
                type_size_align(&resolved_type, effective_is_ptr, abi, &known);
            let field_align = effective_pack.map(|p| nat_align.min(p)).unwrap_or(nat_align).max(1);
            max_align = max_align.max(field_align);

            if let Some(bw) = f.bit_width {
                let unit_bits = elem_size * 8;
                let can_pack = match bf_state {
                    Some((_, unit_sz, used)) => unit_sz == elem_size && used + bw <= unit_bits,
                    None => false,
                };
                if let Some((unit_off, unit_sz, used)) = bf_state.filter(|_| can_pack) {
                    fields_out.push(StructFieldLayout {
                        name: f.name.clone(),
                        type_name: f.type_name.clone(),
                        offset: unit_off,
                        size: unit_sz,
                        align: field_align,
                        is_padding: false,
                        array_len: None,
                        bit_width: Some(bw),
                        bit_offset: Some(used),
                    });
                    bf_state = Some((unit_off, unit_sz, used + bw));
                } else {
                    // Align new bitfield storage unit
                    let rem = offset % field_align;
                    if rem != 0 {
                        let pad = field_align - rem;
                        fields_out.push(StructFieldLayout {
                            name: "padding".to_string(),
                            type_name: "pad".to_string(),
                            offset,
                            size: pad,
                            align: 1,
                            is_padding: true,
                            array_len: None,
                            bit_width: None,
                            bit_offset: None,
                        });
                        offset += pad;
                        padding_bytes += pad;
                    }
                    let unit_off = offset;
                    offset += elem_size;
                    fields_out.push(StructFieldLayout {
                        name: f.name.clone(),
                        type_name: f.type_name.clone(),
                        offset: unit_off,
                        size: elem_size,
                        align: field_align,
                        is_padding: false,
                        array_len: None,
                        bit_width: Some(bw),
                        bit_offset: Some(0),
                    });
                    bf_state = Some((unit_off, elem_size, bw));
                }
                continue;
            }

            bf_state = None;
            let rem = offset % field_align;
            if rem != 0 {
                let pad = field_align - rem;
                fields_out.push(StructFieldLayout {
                    name: "padding".to_string(),
                    type_name: "pad".to_string(),
                    offset,
                    size: pad,
                    align: 1,
                    is_padding: true,
                    array_len: None,
                    bit_width: None,
                    bit_offset: None,
                });
                offset += pad;
                padding_bytes += pad;
            }

            let count = f.array_len.unwrap_or(1);
            let total_field_size = elem_size * count;
            fields_out.push(StructFieldLayout {
                name: f.name.clone(),
                type_name: match f.array_len {
                    Some(0) => format!("{}[]", f.type_name),
                    Some(n) => format!("{}[{n}]", f.type_name),
                    None => f.type_name.clone(),
                },
                offset,
                size: total_field_size,
                align: field_align,
                is_padding: false,
                array_len: f.array_len,
                bit_width: None,
                bit_offset: None,
            });
            offset += total_field_size;
        }

        // Trailing struct alignment padding
        let tail_rem = offset % max_align;
        if tail_rem != 0 {
            let pad = max_align - tail_rem;
            fields_out.push(StructFieldLayout {
                name: "tail padding".to_string(),
                type_name: "pad".to_string(),
                offset,
                size: pad,
                align: 1,
                is_padding: true,
                array_len: None,
                bit_width: None,
                bit_offset: None,
            });
            offset += pad;
            padding_bytes += pad;
        }

        let endian_short = if abi.endian.eq_ignore_ascii_case("big") {
            "BE"
        } else {
            "LE"
        };
        let pack_label = match effective_pack {
            Some(p) => format!("packed({p})"),
            None => format!("align {max_align}"),
        };
        let abi_label = format!("{}-bit {endian_short} · {pack_label}", abi.pointer_bits);

        known.insert(st.name.clone(), (offset, max_align));
        layouts.push(StructLayout {
            name: st.name,
            total_size: offset,
            alignment: max_align,
            padding_bytes,
            abi_label,
            packed_detected: st.packed || st.pragma_pack.is_some(),
            fields: fields_out,
        });
    }

    layouts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_natural_and_packed_c_struct_layouts() {
        let code = r#"
typedef struct {
    uint32_t baudrate;
    uint16_t rx_buf_size;
    uint8_t  flags;
} UartConfig_t;
"#;
        let defs = HashMap::new();
        let nat = compute_struct_layouts(code, &AbiSpec::default(), &defs);
        assert_eq!(nat.len(), 1);
        assert_eq!(nat[0].name, "UartConfig_t");
        assert_eq!(nat[0].total_size, 8);
        assert_eq!(nat[0].padding_bytes, 1);
        assert_eq!(nat[0].alignment, 4);
        assert_eq!(nat[0].fields.len(), 4); // 3 fields + 1 tail padding
        assert!(nat[0].fields[3].is_padding);
        assert_eq!(nat[0].fields[3].offset, 7);

        let packed_abi = AbiSpec {
            pointer_bits: 32,
            endian: "little".to_string(),
            pack: Some(1),
        };
        let packed = compute_struct_layouts(code, &packed_abi, &defs);
        assert_eq!(packed[0].total_size, 7);
        assert_eq!(packed[0].padding_bytes, 0);
    }

    #[test]
    fn computes_nested_structs_and_pointers_across_32_and_64_bit_abi() {
        let code = r#"
typedef struct {
    uint8_t tag;
    void *next;
} Node_t;
"#;
        let defs = HashMap::new();
        let arm32 = compute_struct_layouts(code, &AbiSpec::default(), &defs);
        assert_eq!(arm32[0].total_size, 8);
        assert_eq!(arm32[0].padding_bytes, 3);

        let x64 = compute_struct_layouts(
            code,
            &AbiSpec {
                pointer_bits: 64,
                endian: "little".to_string(),
                pack: None,
            },
            &defs,
        );
        assert_eq!(x64[0].total_size, 16);
        assert_eq!(x64[0].padding_bytes, 7);
    }

    #[test]
    fn ignores_packed_in_comments_or_fields_and_preserves_qualifier_substrings() {
        let code = r#"
typedef struct {
    uint8_t is_packed; // not packed
    uint32_t value;
} struct_hdr_t;

typedef struct {
    const struct_hdr_t hdr;
    uint8_t tail;
} Outer_t;

typedef struct __attribute__((packed)) {
    uint8_t flag;
    uint32_t addr;
} RealPacked_t;
"#;
        let defs = HashMap::new();
        let layouts = compute_struct_layouts(code, &AbiSpec::default(), &defs);
        let hdr = layouts.iter().find(|s| s.name == "struct_hdr_t").unwrap();
        assert!(!hdr.packed_detected, "field/comment containing `packed` must NOT force packed layout");
        assert_eq!(hdr.total_size, 8);
        assert_eq!(hdr.padding_bytes, 3);

        let outer = layouts.iter().find(|s| s.name == "Outer_t").unwrap();
        assert_eq!(outer.fields[0].size, 8, "`struct_hdr_t` name must not be corrupted by `.replace(\"struct\", \"\")`");
        assert_eq!(outer.total_size, 12);

        let real_packed = layouts.iter().find(|s| s.name == "RealPacked_t").unwrap();
        assert!(real_packed.packed_detected);
        assert_eq!(real_packed.total_size, 5);
        assert_eq!(real_packed.padding_bytes, 0);

        assert_eq!(strip_c_type_qualifiers("const volatile __IO uint32_t"), "uint32_t");
        assert_eq!(strip_c_type_qualifiers("const struct_hdr_t"), "struct_hdr_t");
        assert_eq!(strip_c_type_qualifiers("__I GPIO__Input"), "GPIO__Input");
    }

    #[test]
    fn supports_flexible_array_members_and_typedef_aliases() {
        let code = r#"
typedef uint16_t crc16_t;
typedef uint8_t *buf_ptr_t;

typedef struct {
    uint16_t magic;
    crc16_t crc;
    buf_ptr_t owner;
    uint8_t payload[];
} FlexPacket_t;
"#;
        let defs = HashMap::new();
        let layouts = compute_struct_layouts(code, &AbiSpec::default(), &defs);
        assert_eq!(layouts.len(), 1);
        let pkt = &layouts[0];
        assert_eq!(pkt.name, "FlexPacket_t");
        // magic(2) + crc(2) + owner(4) + payload[](0) = 8 bytes total (not 9 or 12!)
        assert_eq!(pkt.total_size, 8);
        let payload = pkt.fields.iter().find(|f| f.name == "payload").unwrap();
        assert_eq!(payload.offset, 8);
        assert_eq!(payload.size, 0);
        assert_eq!(payload.array_len, Some(0));
        assert_eq!(payload.type_name, "uint8_t[]");
    }

    #[test]
    fn parses_cmsis_io_qualified_register_structs_with_exact_names_types_and_offsets() {
        let code = r#"
typedef struct
{
  __IO uint32_t MODER;       /*!< GPIO port mode register,               Address offset: 0x00      */
  __IO uint32_t OTYPER;      /*!< GPIO port output type register,        Address offset: 0x04      */
  __IO uint32_t OSPEEDR;     /*!< GPIO port output speed register,       Address offset: 0x08      */
  __IO uint32_t PUPDR;       /*!< GPIO port pull-up/pull-down register,  Address offset: 0x0C      */
  __I  uint32_t IDR;         /*!< GPIO port input data register,         Address offset: 0x10      */
  __IO uint32_t ODR;         /*!< GPIO port output data register,        Address offset: 0x14      */
  __O  uint32_t BSRR;        /*!< GPIO port bit set/reset register,      Address offset: 0x18      */
  __IO uint32_t LCKR;        /*!< GPIO port configuration lock register, Address offset: 0x1C      */
  __IO uint32_t AFR[2];      /*!< GPIO alternate function registers,     Address offset: 0x20-0x24 */
  __IO uint32_t BRR;         /*!< GPIO Bit Reset register,               Address offset: 0x28      */
} GPIO_TypeDef;

typedef struct {
  __IO uint16_t CR1;
       uint16_t RESERVED0;
  __IO uint8_t  FLAG;
  __IO uint8_t  CTRL;
  __IO uint16_t SR;
} SPI_Compact_TypeDef;

typedef __packed struct {
  __IO uint8_t  tag;
  __IO uint32_t addr;
} PackedCmsis_t;
"#;
        let defs = HashMap::new();
        let layouts = compute_struct_layouts(code, &AbiSpec::default(), &defs);
        let gpio = layouts.iter().find(|s| s.name == "GPIO_TypeDef").unwrap();
        assert_eq!(gpio.total_size, 44);
        assert_eq!(gpio.padding_bytes, 0);
        let names: Vec<&str> = gpio.fields.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["MODER", "OTYPER", "OSPEEDR", "PUPDR", "IDR", "ODR", "BSRR", "LCKR", "AFR", "BRR"]
        );
        assert_eq!(gpio.fields[0].type_name, "uint32_t");
        assert_eq!(gpio.fields[0].offset, 0x00);
        assert_eq!(gpio.fields[6].name, "BSRR");
        assert_eq!(gpio.fields[6].offset, 0x18);
        assert_eq!(gpio.fields[8].name, "AFR");
        assert_eq!(gpio.fields[8].type_name, "uint32_t[2]");
        assert_eq!(gpio.fields[8].offset, 0x20);
        assert_eq!(gpio.fields[8].size, 8);
        assert_eq!(gpio.fields[9].name, "BRR");
        assert_eq!(gpio.fields[9].offset, 0x28);

        let spi = layouts.iter().find(|s| s.name == "SPI_Compact_TypeDef").unwrap();
        assert_eq!(spi.total_size, 8);
        assert_eq!(spi.fields[0].name, "CR1");
        assert_eq!(spi.fields[0].size, 2);
        assert_eq!(spi.fields[1].offset, 2);
        assert_eq!(spi.fields[2].name, "FLAG");
        assert_eq!(spi.fields[2].size, 1);
        assert_eq!(spi.fields[2].offset, 4);
        assert_eq!(spi.fields[3].name, "CTRL");
        assert_eq!(spi.fields[3].offset, 5);
        assert_eq!(spi.fields[4].name, "SR");
        assert_eq!(spi.fields[4].offset, 6);

        let packed = layouts.iter().find(|s| s.name == "PackedCmsis_t").unwrap();
        assert!(packed.packed_detected);
        assert_eq!(packed.total_size, 5);
        assert_eq!(packed.fields[0].name, "tag");
        assert_eq!(packed.fields[1].name, "addr");
        assert_eq!(packed.fields[1].offset, 1);
    }
}
