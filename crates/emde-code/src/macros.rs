use crate::cache::{
    get_cached_project_defines, hash_cli_defines, put_cached_project_defines, relative_slash_path,
    scan_project_files, CachedEnumFileIndex, CachedEnumerator, CachedFile, CachedMacroDef,
};
use crate::symbols::{cached_enums_index, SymbolOrigin};
use crate::{parse_tree, SupportedLang};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, OnceLock};
use tree_sitter::Node;

#[derive(Debug, Clone)]
pub struct MacroDef {
    pub name: String,
    pub params: Option<Vec<String>>,
    pub body: String,
    pub origin: SymbolOrigin,
    pub source_file: Option<String>,
    pub source_line: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacroEvalResult {
    pub name: String,
    pub raw_body: String,
    pub expanded: String,
    pub numeric_value: Option<i64>,
    pub hex_value: Option<String>,
    pub origin: SymbolOrigin,
    pub source_file: Option<String>,
    pub source_line: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InactiveRegion {
    pub start_line: usize, // 1-based inclusive
    pub end_line: usize,   // 1-based inclusive
    pub condition: String,
}

fn define_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(\([^)]*\))?(?:\s+(.*))?$").unwrap()
    })
}

fn defined_paren_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bdefined\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)").unwrap())
}

fn defined_bare_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bdefined\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap())
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn has_define_directive(code: &str) -> bool {
    code.contains('#') && code.contains("define")
}

fn parse_cached_defines_from_str(source: &str) -> Vec<CachedMacroDef> {
    if !has_define_directive(source) {
        return Vec::new();
    }
    let def_re = define_re();
    let lines: Vec<&str> = source.lines().collect();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let trimmed_start = lines[i].trim_start();
        if !trimmed_start.starts_with('#') {
            i += 1;
            continue;
        }
        let line_no = i + 1;
        let has_cont = lines[i].trim_end().ends_with('\\');
        let owned_combined;
        let line_ref: &str = if has_cont {
            let mut combined = lines[i].to_string();
            while combined.trim_end().ends_with('\\') && i + 1 < lines.len() {
                combined = combined.trim_end().trim_end_matches('\\').to_string();
                i += 1;
                combined.push(' ');
                combined.push_str(lines[i].trim());
            }
            owned_combined = combined;
            &owned_combined
        } else {
            lines[i]
        };

        if let Some(caps) = def_re.captures(line_ref) {
            let name = caps.get(1).unwrap().as_str().to_string();
            let params = caps.get(2).map(|m| {
                let inner = m.as_str().trim_start_matches('(').trim_end_matches(')');
                inner
                    .split(',')
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty())
                    .collect::<Vec<_>>()
            });
            let raw_body = caps
                .get(3)
                .map(|m| strip_line_comment(m.as_str()).trim().to_string())
                .unwrap_or_default();

            out.push(CachedMacroDef {
                name,
                params,
                body: raw_body,
                source_line: line_no,
            });
        }
        i += 1;
    }
    out
}

fn cached_defines_for_file(file: &CachedFile) -> &Arc<Vec<CachedMacroDef>> {
    file.defines
        .get_or_init(|| Arc::new(parse_cached_defines_from_str(&file.content)))
}

/// Extract `#define` definitions from C/C++ text with an explicit typed `SymbolOrigin`.
pub fn parse_defines_with_origin(
    source: &str,
    origin: SymbolOrigin,
    out: &mut HashMap<String, MacroDef>,
) {
    let source_file = match &origin {
        SymbolOrigin::WorkspaceFile { rel_path } => Some(rel_path.clone()),
        SymbolOrigin::Sysinc { .. } | SymbolOrigin::Toolchain { .. } => {
            Some(origin.display_rel_path())
        }
        SymbolOrigin::CurrentSnippet
        | SymbolOrigin::CurrentDocument
        | SymbolOrigin::CliDefine
        | SymbolOrigin::MacroVirtual => None,
    };
    for item in parse_cached_defines_from_str(source) {
        out.insert(
            item.name.clone(),
            MacroDef {
                name: item.name,
                params: item.params,
                body: item.body,
                origin: origin.clone(),
                source_file: source_file.clone(),
                source_line: Some(item.source_line),
            },
        );
    }
}

/// Extract `#define` definitions from C/C++ text (supporting backslash line continuations).
pub fn parse_defines_from_source(
    source: &str,
    rel_path: Option<&str>,
    out: &mut HashMap<String, MacroDef>,
) {
    let origin = match rel_path {
        Some(rel) => SymbolOrigin::from_display_rel(rel),
        None => SymbolOrigin::MacroVirtual,
    };
    parse_defines_with_origin(source, origin, out);
}

/// Strip C `//` and `/* ... */` comments while preserving string/char literals (e.g. `"https://..."`)
/// and keeping tokens after inline block comments (`/* c */ 42` -> ` 42`).
fn strip_line_comment(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    let mut in_quote: Option<u8> = None;
    let mut last_copy = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                in_quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            in_quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'/' {
                out.push_str(&s[last_copy..i]);
                return out;
            }
            if bytes[i + 1] == b'*' {
                out.push_str(&s[last_copy..i]);
                out.push(' ');
                i += 2;
                let mut closed = false;
                while i + 1 < bytes.len() {
                    if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        i += 2;
                        closed = true;
                        break;
                    }
                    i += 1;
                }
                if !closed {
                    return out;
                }
                last_copy = i;
                continue;
            }
        }
        i += 1;
    }

    out.push_str(&s[last_copy..]);
    out
}

/// Shared, cache-backed macro collection avoiding unnecessary `HashMap` cloning on warm hits
/// when `current_code` introduces no `#define` directives.
pub fn collect_project_defines_shared(
    workspace_root: &Path,
    project_root: Option<&Path>,
    cli_defines: &[(String, String)],
    current_code: Option<&str>,
) -> Arc<HashMap<String, MacroDef>> {
    let search_root = project_root.unwrap_or(workspace_root);
    let scanned = scan_project_files(search_root);
    let loaded_files = &scanned.files;

    let cli_hash = hash_cli_defines(cli_defines);
    let fingerprint = scanned.defines_fingerprint;

    let base_map = if let Some(hit) =
        get_cached_project_defines(workspace_root, search_root, cli_hash, fingerprint)
    {
        hit
    } else {
        let mut map = HashMap::new();
        for cf in loaded_files.iter() {
            if !cf.has_define {
                continue;
            }
            let rel = relative_slash_path(&cf.path, &[workspace_root, search_root]);
            for item in cached_defines_for_file(cf).iter() {
                map.insert(
                    item.name.clone(),
                    MacroDef {
                        name: item.name.clone(),
                        params: item.params.clone(),
                        body: item.body.clone(),
                        origin: SymbolOrigin::WorkspaceFile {
                            rel_path: rel.clone(),
                        },
                        source_file: Some(rel.clone()),
                        source_line: Some(item.source_line),
                    },
                );
            }
        }
        for (k, v) in cli_defines {
            map.insert(
                k.clone(),
                MacroDef {
                    name: k.clone(),
                    params: None,
                    body: v.clone(),
                    origin: SymbolOrigin::CliDefine,
                    source_file: None,
                    source_line: None,
                },
            );
        }
        let shared = Arc::new(map);
        put_cached_project_defines(
            workspace_root,
            search_root,
            cli_hash,
            fingerprint,
            Arc::clone(&shared),
        );
        shared
    };

    if let Some(code) = current_code {
        if has_define_directive(code) {
            let mut merged = (*base_map).clone();
            parse_defines_with_origin(code, SymbolOrigin::CurrentSnippet, &mut merged);
            return Arc::new(merged);
        }
    }

    base_map
}

/// Zero-copy layered macro lookup table sharing a cached workspace `Arc<HashMap>` underneath
/// an optional excluded file path (`file_predefines` in O(1), zero clone!) and a tiny overlay
/// holding same-document peer defines and active-block defines.
#[derive(Debug, Clone)]
pub struct MacroScope {
    base: Arc<HashMap<String, MacroDef>>,
    excluded_file: Option<String>,
    overlay: HashMap<String, MacroDef>,
}

fn empty_macro_map() -> Arc<HashMap<String, MacroDef>> {
    static EMPTY: OnceLock<Arc<HashMap<String, MacroDef>>> = OnceLock::new();
    Arc::clone(EMPTY.get_or_init(|| Arc::new(HashMap::new())))
}

fn macro_matches_normalized_file(def: &MacroDef, normalized_target: &str) -> bool {
    if let SymbolOrigin::WorkspaceFile { ref rel_path } = def.origin {
        if normalize_macro_rel_path(rel_path) == normalized_target {
            return true;
        }
    }
    def.source_file
        .as_deref()
        .is_some_and(|sf| normalize_macro_rel_path(sf) == normalized_target)
}

impl MacroScope {
    pub fn empty() -> Self {
        Self {
            base: empty_macro_map(),
            excluded_file: None,
            overlay: HashMap::new(),
        }
    }

    pub fn from_base(base: Arc<HashMap<String, MacroDef>>) -> Self {
        Self {
            base,
            excluded_file: None,
            overlay: HashMap::new(),
        }
    }

    /// Exclude macros originating from `path` in `base` in O(1) without cloning `base`.
    pub fn with_excluded_file(mut self, path: &str) -> Self {
        self.excluded_file = Some(normalize_macro_rel_path(path));
        self
    }

    pub fn insert_from_source(&mut self, source: &str, origin: SymbolOrigin) {
        parse_defines_with_origin(source, origin, &mut self.overlay);
    }

    pub fn insert_from_rel_path(&mut self, source: &str, rel_path: Option<&str>) {
        parse_defines_from_source(source, rel_path, &mut self.overlay);
    }

    /// Overlay cached `#define` definitions from a real workspace file (e.g. an anchored file
    /// or its local `#include "..."` companion header) without cloning `base`.
    pub fn insert_cached_file_defines(&mut self, cf: &CachedFile, rel_path: &str) {
        if !cf.has_define {
            return;
        }
        let rel = rel_path.to_string();
        for item in cached_defines_for_file(cf).iter() {
            self.overlay.insert(
                item.name.clone(),
                MacroDef {
                    name: item.name.clone(),
                    params: item.params.clone(),
                    body: item.body.clone(),
                    origin: SymbolOrigin::WorkspaceFile {
                        rel_path: rel.clone(),
                    },
                    source_file: Some(rel.clone()),
                    source_line: Some(item.source_line),
                },
            );
        }
    }

    #[inline]
    pub fn overlay_get(&self, name: &str) -> Option<&MacroDef> {
        self.overlay.get(name)
    }

    #[inline]
    pub fn base_arc(&self) -> &Arc<HashMap<String, MacroDef>> {
        &self.base
    }

    #[inline]
    pub fn overlay_len(&self) -> usize {
        self.overlay.len()
    }
}

/// Scope-aware zero-copy macro collection supporting BOTH full workspaces (cached project scan + CLI `-D`)
/// and standalone documents (`workspace_root: None` — zero disk scan, zero cache pollution),
/// while layering same-document peer C/C++ blocks (`CurrentDocument`) below the active block (`CurrentSnippet`)
/// WITHOUT cloning the workspace macro table.
pub fn collect_defines_for_scope(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    cli_defines: &[(String, String)],
    peer_code: Option<&str>,
    current_code: Option<&str>,
) -> MacroScope {
    let mut scope = match workspace_root {
        Some(ws) => MacroScope::from_base(collect_project_defines_shared(
            ws,
            project_root,
            cli_defines,
            None,
        )),
        None => MacroScope::empty(),
    };

    if let Some(peer) = peer_code {
        if has_define_directive(peer) {
            scope.insert_from_source(peer, SymbolOrigin::CurrentDocument);
        }
    }
    if let Some(code) = current_code {
        if has_define_directive(code) {
            scope.insert_from_source(code, SymbolOrigin::CurrentSnippet);
        }
    }
    scope
}

/// Collect macros from project defines (`-D`), project `.h`/`.c` files, and the active code block.
pub fn collect_project_defines(
    workspace_root: &Path,
    project_root: Option<&Path>,
    cli_defines: &[(String, String)],
    current_code: Option<&str>,
) -> HashMap<String, MacroDef> {
    let shared = collect_project_defines_shared(workspace_root, project_root, cli_defines, current_code);
    Arc::try_unwrap(shared).unwrap_or_else(|arc| (*arc).clone())
}

fn substitute_macro_params(body: &str, params: &[String], args: &[String]) -> String {
    let bytes = body.as_bytes();
    let mut out = String::with_capacity(body.len() + 16);
    let mut last = 0usize;
    let mut i = 0usize;
    let mut prev_is_word = false;

    while i < bytes.len() {
        let b = bytes[i];
        if !prev_is_word && is_ident_start(b) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_ident_continue(bytes[i]) {
                i += 1;
            }
            let ident = &body[start..i];
            if let Some(pos) = params.iter().position(|p| p == ident) {
                out.push_str(&body[last..start]);
                out.push('(');
                out.push_str(&args[pos]);
                out.push(')');
                last = i;
            }
            prev_is_word = true;
        } else {
            prev_is_word = is_ident_continue(b);
            i += 1;
        }
    }
    out.push_str(&body[last..]);
    out
}

pub trait MacroLookup {
    fn get_macro(&self, name: &str) -> Option<&MacroDef>;
    fn has_macro(&self, name: &str) -> bool {
        self.get_macro(name).is_some()
    }
}

impl MacroLookup for HashMap<String, MacroDef> {
    #[inline]
    fn get_macro(&self, name: &str) -> Option<&MacroDef> {
        self.get(name)
    }
}

impl MacroLookup for MacroScope {
    #[inline]
    fn get_macro(&self, name: &str) -> Option<&MacroDef> {
        if let Some(def) = self.overlay.get(name) {
            return Some(def);
        }
        let def = self.base.get(name)?;
        if let Some(ref target) = self.excluded_file {
            if macro_matches_normalized_file(def, target) {
                return None;
            }
        }
        Some(def)
    }
}

impl<T: MacroLookup + ?Sized> MacroLookup for &T {
    #[inline]
    fn get_macro(&self, name: &str) -> Option<&MacroDef> {
        (**self).get_macro(name)
    }
}

impl<T: MacroLookup + ?Sized> MacroLookup for Arc<T> {
    #[inline]
    fn get_macro(&self, name: &str) -> Option<&MacroDef> {
        (**self).get_macro(name)
    }
}

struct CombinedLookup<'a, P: MacroLookup + ?Sized, F: MacroLookup + ?Sized> {
    primary: &'a P,
    fallback: &'a F,
}

impl<'a, P: MacroLookup + ?Sized, F: MacroLookup + ?Sized> MacroLookup
    for CombinedLookup<'a, P, F>
{
    #[inline]
    fn get_macro(&self, name: &str) -> Option<&MacroDef> {
        self.primary
            .get_macro(name)
            .or_else(|| self.fallback.get_macro(name))
    }
}

struct OverlayLookup<'a, B: MacroLookup + ?Sized> {
    base: &'a B,
    overrides: &'a HashMap<String, Option<MacroDef>>,
}

impl<'a, B: MacroLookup + ?Sized> MacroLookup for OverlayLookup<'a, B> {
    #[inline]
    fn get_macro(&self, name: &str) -> Option<&MacroDef> {
        match self.overrides.get(name) {
            Some(opt) => opt.as_ref(),
            None => self.base.get_macro(name),
        }
    }
}

fn expand_macro_expr_lookup<L: MacroLookup + ?Sized>(
    expr: &str,
    defines: &L,
    depth: usize,
    visiting: &mut HashSet<String>,
) -> String {
    if depth >= 16 {
        return expr.to_string();
    }
    let bytes = expr.as_bytes();
    let mut result = String::with_capacity(expr.len());
    let mut last = 0usize;
    let mut i = 0usize;
    let mut prev_is_word = false;

    while i < bytes.len() {
        let b = bytes[i];
        if !prev_is_word && is_ident_start(b) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_ident_continue(bytes[i]) {
                i += 1;
            }
            let end = i;
            let name = &expr[start..end];
            prev_is_word = true;

            if !visiting.contains(name) {
                if let Some(def) = defines.get_macro(name) {
                    if let Some(ref params) = def.params {
                        let mut p = end;
                        while p < bytes.len() && bytes[p].is_ascii_whitespace() {
                            p += 1;
                        }
                        if p < bytes.len() && bytes[p] == b'(' {
                            if let Some((args, close_end)) = parse_macro_call_args(expr, p) {
                                if args.len() == params.len() {
                                    let substituted = substitute_macro_params(&def.body, params, &args);
                                    visiting.insert(name.to_string());
                                    let expanded = expand_macro_expr_lookup(
                                        &substituted,
                                        defines,
                                        depth + 1,
                                        visiting,
                                    );
                                    visiting.remove(name);
                                    result.push_str(&expr[last..start]);
                                    result.push_str(&expanded);
                                    last = close_end;
                                    i = close_end;
                                    prev_is_word = false;
                                    continue;
                                }
                            }
                        }
                    } else if !def.body.is_empty() {
                        visiting.insert(name.to_string());
                        let expanded =
                            expand_macro_expr_lookup(&def.body, defines, depth + 1, visiting);
                        visiting.remove(name);
                        result.push_str(&expr[last..start]);
                        result.push_str(&expanded);
                        last = end;
                        continue;
                    }
                }
            }
        } else {
            prev_is_word = is_ident_continue(b);
            i += 1;
        }
    }

    if last == 0 {
        expr.to_string()
    } else {
        result.push_str(&expr[last..]);
        result
    }
}

/// Expand object-like and simple function-like macros recursively with cycle guard.
pub fn expand_macro_expr<L: MacroLookup + ?Sized>(
    expr: &str,
    defines: &L,
    depth: usize,
    visiting: &mut HashSet<String>,
) -> String {
    expand_macro_expr_lookup(expr, defines, depth, visiting)
}

fn parse_macro_call_args(src: &str, open_paren: usize) -> Option<(Vec<String>, usize)> {
    let bytes = src.as_bytes();
    if bytes.get(open_paren) != Some(&b'(') {
        return None;
    }
    let mut depth = 0i32;
    let mut args = Vec::new();
    let mut cur_start = open_paren + 1;
    let mut i = open_paren;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    let slice = src[cur_start..i].trim();
                    if !slice.is_empty() || !args.is_empty() {
                        args.push(slice.to_string());
                    }
                    return Some((args, i + 1));
                }
            }
            b',' if depth == 1 => {
                args.push(src[cur_start..i].trim().to_string());
                cur_start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Evaluate a macro name (or short expression) into expanded text + optional constant integer value.
pub fn evaluate_macro<L: MacroLookup + ?Sized>(
    name: &str,
    defines: &L,
) -> Option<MacroEvalResult> {
    evaluate_macro_lookup(name, defines)
}

fn extract_raw_enums_from_source(source: &str) -> CachedEnumFileIndex {
    let mut groups = Vec::new();
    let mut names = HashSet::new();
    if !source.contains("enum") {
        return CachedEnumFileIndex { groups, names };
    }
    let Some(tree) = parse_tree(SupportedLang::C, source) else {
        return CachedEnumFileIndex { groups, names };
    };
    let bytes = source.as_bytes();

    fn walk_enums(
        node: Node,
        bytes: &[u8],
        groups: &mut Vec<Vec<CachedEnumerator>>,
        names: &mut HashSet<String>,
    ) {
        if node.kind() == "enum_specifier" {
            if let Some(body) = node.child_by_field_name("body") {
                let mut group = Vec::new();
                let mut cur = body.walk();
                for child in body.children(&mut cur) {
                    if child.kind() != "enumerator" {
                        continue;
                    }
                    let Some(name_node) = child.child_by_field_name("name") else {
                        continue;
                    };
                    let Ok(name_raw) = name_node.utf8_text(bytes) else {
                        continue;
                    };
                    let name = name_raw.trim().to_string();
                    if name.is_empty() {
                        continue;
                    }
                    let line_no = child.start_position().row + 1;
                    let raw_expr = child
                        .child_by_field_name("value")
                        .and_then(|v| v.utf8_text(bytes).ok())
                        .map(|s| strip_line_comment(s).trim().to_string())
                        .filter(|s| !s.is_empty());
                    names.insert(name.clone());
                    group.push(CachedEnumerator {
                        name,
                        raw_expr,
                        line_no,
                    });
                }
                if !group.is_empty() {
                    groups.push(group);
                }
            }
            return;
        }
        let mut cur = node.walk();
        for ch in node.children(&mut cur) {
            walk_enums(ch, bytes, groups, names);
        }
    }

    walk_enums(tree.root_node(), bytes, &mut groups, &mut names);
    CachedEnumFileIndex { groups, names }
}

fn materialize_enum_groups<L: MacroLookup + ?Sized>(
    groups: &[Vec<CachedEnumerator>],
    origin: &SymbolOrigin,
    defines: &L,
    out: &mut HashMap<String, MacroDef>,
) {
    let source_file = match origin {
        SymbolOrigin::WorkspaceFile { rel_path } => Some(rel_path.clone()),
        SymbolOrigin::Sysinc { .. } | SymbolOrigin::Toolchain { .. } => {
            Some(origin.display_rel_path())
        }
        SymbolOrigin::CurrentSnippet
        | SymbolOrigin::CurrentDocument
        | SymbolOrigin::CliDefine
        | SymbolOrigin::MacroVirtual => None,
    };
    for group in groups {
        let mut next_val: i128 = 0;
        for item in group {
            let (val_opt, body_str) = if let Some(ref expr) = item.raw_expr {
                let lookup = CombinedLookup {
                    primary: defines,
                    fallback: out,
                };
                let mut visiting = HashSet::new();
                visiting.insert(item.name.clone());
                let expanded = expand_macro_expr_lookup(expr, &lookup, 0, &mut visiting);
                let evaluated = eval_c_const_expr(&expanded);
                (evaluated, expr.clone())
            } else {
                (Some(next_val), next_val.to_string())
            };

            if let Some(v) = val_opt {
                next_val = v.saturating_add(1);
            } else {
                next_val = next_val.saturating_add(1);
            }

            out.insert(
                item.name.clone(),
                MacroDef {
                    name: item.name.clone(),
                    params: None,
                    body: body_str,
                    origin: origin.clone(),
                    source_file: source_file.clone(),
                    source_line: Some(item.line_no),
                },
            );
        }
    }
}

/// Extract C/C++ `enum` enumerators (including explicit expressions & implicit auto-incrementing
/// values) using Tree-sitter AST so selecting enum constants (e.g. `FOC_MODE_OPEN_LOOP`) surfaces
/// the unified HEX / DEC / BIN + Bit Inspector dashboard without polluting `#ifdef` macros.
pub fn parse_enum_constants_from_source<L: MacroLookup + ?Sized>(
    source: &str,
    rel_path: Option<&str>,
    defines: &L,
    out: &mut HashMap<String, MacroDef>,
) {
    if !source.contains("enum") {
        return;
    }
    let idx = extract_raw_enums_from_source(source);
    let origin = match rel_path {
        Some(rel) => SymbolOrigin::from_display_rel(rel),
        None => SymbolOrigin::MacroVirtual,
    };
    materialize_enum_groups(&idx.groups, &origin, defines, out);
}

fn evaluate_macro_lookup<L: MacroLookup + ?Sized>(name: &str, defines: &L) -> Option<MacroEvalResult> {
    let def = defines.get_macro(name)?;
    let mut visiting = HashSet::new();
    visiting.insert(name.to_string());
    let expanded = if def.params.is_some() {
        def.body.clone()
    } else if def.body.is_empty() {
        "1 (flag)".to_string()
    } else {
        expand_macro_expr_lookup(&def.body, defines, 0, &mut visiting)
    };

    let numeric_value = if def.params.is_some() {
        None
    } else if def.body.is_empty() {
        Some(1)
    } else {
        eval_c_const_expr(&expanded).and_then(|v| i64::try_from(v).ok())
    };

    let hex_value = numeric_value.map(|v| {
        if v >= 0 {
            format!("0x{:X}", v as u64)
        } else {
            format!("-0x{:X}", v.unsigned_abs())
        }
    });

    Some(MacroEvalResult {
        name: def.name.clone(),
        raw_body: if let Some(ref p) = def.params {
            format!("({}) {}", p.join(", "), def.body)
        } else {
            def.body.clone()
        },
        expanded,
        numeric_value,
        hex_value,
        origin: def.origin.clone(),
        source_file: def.source_file.clone(),
        source_line: def.source_line,
    })
}

/// Fast whole-word pre-filter checking whether `source` likely defines `name` as an `enum`
/// enumerator rather than merely returning or comparing it (`return HAL_OK;`, `status != HAL_OK`).
/// Only used to prioritize which files enter Tree-sitter AST indexing first (never replaces AST).
fn file_likely_defines_enum_member(source: &str, name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let bytes = source.as_bytes();
    let nlen = name.len();
    for (idx, _) in source.match_indices(name) {
        if idx > 0 && is_ident_continue(bytes[idx - 1]) {
            continue;
        }
        let end = idx + nlen;
        if end < bytes.len() && is_ident_continue(bytes[end]) {
            continue;
        }
        let line_start = source[..idx].rfind('\n').map(|p| p + 1).unwrap_or(0);
        let line_end = source[end..].find('\n').map(|p| end + p).unwrap_or(source.len());
        let line = &source[line_start..line_end];
        let trimmed = line.trim_start();
        if trimmed.starts_with("//") || trimmed.starts_with('*') || trimmed.starts_with("/*") {
            continue;
        }
        let before = source[line_start..idx].trim_end();
        let after = source[end..line_end].trim_start();
        let prev_ok = before.is_empty()
            || before.ends_with('{')
            || before.ends_with(',')
            || before.ends_with("*/");
        if !prev_ok {
            continue;
        }
        let next_ok = after.is_empty()
            || after.starts_with(',')
            || after.starts_with('=')
            || after.starts_with('}')
            || after.starts_with('/')
            || after.starts_with('\\');
        if next_ok {
            return true;
        }
    }
    false
}

/// Evaluate a C `enum` constant across project headers/sources and active code block.
pub fn evaluate_enum_constant<L: MacroLookup + ?Sized>(
    workspace_root: &Path,
    project_root: Option<&Path>,
    name: &str,
    defines: &L,
    current_code: Option<&str>,
) -> Option<MacroEvalResult> {
    evaluate_enum_constant_in_scope(
        Some(workspace_root),
        project_root,
        name,
        defines,
        None,
        current_code,
    )
}

/// Scope-aware C `enum` constant evaluation across optional workspace files, same-document peer
/// code blocks, and the active code block (zero disk scan when `workspace_root` is `None`).
pub fn evaluate_enum_constant_in_scope<L: MacroLookup + ?Sized>(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    name: &str,
    defines: &L,
    peer_code: Option<&str>,
    current_code: Option<&str>,
) -> Option<MacroEvalResult> {
    evaluate_enum_constant_with_extra_files(
        workspace_root,
        project_root,
        &[],
        name,
        defines,
        peer_code,
        current_code,
    )
}

/// Like `evaluate_enum_constant_in_scope`, prioritizing `extra_files` (anchor-local TU files such
/// as `key.c` + sibling `../Inc/key.h`) ahead of `project_root` so out-of-projectRoot anchored
/// code blocks evaluate their own `enum` constants cleanly.
pub fn evaluate_enum_constant_with_extra_files<L: MacroLookup + ?Sized>(
    workspace_root: Option<&Path>,
    project_root: Option<&Path>,
    extra_files: &[Arc<CachedFile>],
    name: &str,
    defines: &L,
    peer_code: Option<&str>,
    current_code: Option<&str>,
) -> Option<MacroEvalResult> {
    let mut found_anywhere = false;
    let mut extra_matched: Vec<Arc<CachedFile>> = Vec::new();
    for cf in extra_files {
        if !cf.has_enum || !cf.content.contains(name) {
            continue;
        }
        if cached_enums_index(cf).names.contains(name) {
            found_anywhere = true;
            extra_matched.push(Arc::clone(cf));
            break;
        }
    }

    let mut snippet_idx: Option<CachedEnumFileIndex> = None;
    if !found_anywhere {
        if let Some(code) = current_code {
            if code.contains("enum") && code.contains(name) {
                let idx = extract_raw_enums_from_source(code);
                if idx.names.contains(name) {
                    found_anywhere = true;
                }
                snippet_idx = Some(idx);
            }
        }
    }
    let mut peer_idx: Option<CachedEnumFileIndex> = None;
    if !found_anywhere {
        if let Some(peer) = peer_code {
            if peer.contains("enum") && peer.contains(name) {
                let idx = extract_raw_enums_from_source(peer);
                if idx.names.contains(name) {
                    found_anywhere = true;
                }
                peer_idx = Some(idx);
            }
        }
    }

    let scanned = if !found_anywhere {
        workspace_root.map(|ws| {
            let search_root = project_root.unwrap_or(ws);
            (ws, search_root, scan_project_files(search_root))
        })
    } else {
        None
    };

    // Scan cached single-pass AST enum indices only when a real workspace is active.
    // Prioritize already-indexed files and likely header/enum-definition files before falling
    // back so symbols like `HAL_OK` never trigger Tree-sitter parses on 40 `.c` call-site files.
    let mut matched_files: Vec<Arc<CachedFile>> = Vec::new();
    if !found_anywhere {
        if let Some((_, _, ref sc)) = scanned {
            let is_header = |cf: &CachedFile| {
                cf.path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|ext| {
                        ext.eq_ignore_ascii_case("h")
                            || ext.eq_ignore_ascii_case("hpp")
                            || ext.eq_ignore_ascii_case("hh")
                            || ext.eq_ignore_ascii_case("hxx")
                    })
            };
            let mut primary_headers: Vec<&Arc<CachedFile>> = Vec::new();
            let mut primary_sources: Vec<&Arc<CachedFile>> = Vec::new();
            let mut fallback: Vec<&Arc<CachedFile>> = Vec::new();
            for cf in sc.files.iter() {
                if !cf.has_enum {
                    continue;
                }
                if let Some(ast) = cf.ast_index.get() {
                    if ast.enums.names.contains(name) {
                        found_anywhere = true;
                        matched_files.push(Arc::clone(cf));
                        break;
                    }
                    continue;
                }
                if !cf.content.contains(name) {
                    continue;
                }
                if file_likely_defines_enum_member(&cf.content, name) {
                    if is_header(cf) {
                        primary_headers.push(cf);
                    } else {
                        primary_sources.push(cf);
                    }
                } else {
                    fallback.push(cf);
                }
            }
            if !found_anywhere {
                for cf in primary_headers.into_iter().chain(primary_sources) {
                    if cached_enums_index(cf).names.contains(name) {
                        found_anywhere = true;
                        matched_files.push(Arc::clone(cf));
                        break;
                    }
                }
            }
            if !found_anywhere {
                for cf in fallback {
                    if cached_enums_index(cf).names.contains(name) {
                        found_anywhere = true;
                        matched_files.push(Arc::clone(cf));
                        break;
                    }
                }
            }
        }
    }

    if !found_anywhere {
        return None;
    }

    let mut enums: HashMap<String, MacroDef> = HashMap::new();
    for cf in &extra_matched {
        let idx = cached_enums_index(cf);
        let mut roots: Vec<&Path> = Vec::with_capacity(2);
        if let Some(ws) = workspace_root {
            roots.push(ws);
        }
        if let Some(pr) = project_root {
            roots.push(pr);
        }
        let rel = relative_slash_path(&cf.path, &roots);
        let origin = SymbolOrigin::WorkspaceFile { rel_path: rel };
        materialize_enum_groups(&idx.groups, &origin, defines, &mut enums);
    }
    if let Some((ws, search_root, _)) = scanned.as_ref() {
        for cf in &matched_files {
            let idx = cached_enums_index(cf);
            let rel = relative_slash_path(&cf.path, &[ws, search_root]);
            let origin = SymbolOrigin::WorkspaceFile { rel_path: rel };
            materialize_enum_groups(&idx.groups, &origin, defines, &mut enums);
        }
    }
    if let Some(ref idx) = peer_idx {
        materialize_enum_groups(&idx.groups, &SymbolOrigin::CurrentDocument, defines, &mut enums);
    }
    if let Some(ref idx) = snippet_idx {
        materialize_enum_groups(&idx.groups, &SymbolOrigin::CurrentSnippet, defines, &mut enums);
    }

    if !enums.contains_key(name) {
        return None;
    }
    let lookup = CombinedLookup {
        primary: &enums,
        fallback: defines,
    };
    let result = evaluate_macro_lookup(name, &lookup);
    if result.as_ref().is_some_and(|r| r.numeric_value.is_some()) {
        return result;
    }

    // Cross-file / cross-block enum dependency fallback
    let mut all_enums = HashMap::new();
    for cf in extra_files {
        if !cf.has_enum {
            continue;
        }
        let idx = cached_enums_index(cf);
        let mut roots: Vec<&Path> = Vec::with_capacity(2);
        if let Some(ws) = workspace_root {
            roots.push(ws);
        }
        if let Some(pr) = project_root {
            roots.push(pr);
        }
        let rel = relative_slash_path(&cf.path, &roots);
        let origin = SymbolOrigin::WorkspaceFile { rel_path: rel };
        materialize_enum_groups(&idx.groups, &origin, defines, &mut all_enums);
    }
    if let Some((ws, search_root, ref sc)) = scanned {
        for cf in sc.files.iter() {
            if !cf.has_enum {
                continue;
            }
            let idx = cached_enums_index(cf);
            let rel = relative_slash_path(&cf.path, &[ws, search_root]);
            let origin = SymbolOrigin::WorkspaceFile { rel_path: rel };
            materialize_enum_groups(&idx.groups, &origin, defines, &mut all_enums);
        }
    }
    if let Some(peer) = peer_code {
        if peer.contains("enum") {
            let idx = peer_idx.unwrap_or_else(|| extract_raw_enums_from_source(peer));
            materialize_enum_groups(
                &idx.groups,
                &SymbolOrigin::CurrentDocument,
                defines,
                &mut all_enums,
            );
        }
    }
    if let Some(code) = current_code {
        if code.contains("enum") {
            let idx = snippet_idx.unwrap_or_else(|| extract_raw_enums_from_source(code));
            materialize_enum_groups(
                &idx.groups,
                &SymbolOrigin::CurrentSnippet,
                defines,
                &mut all_enums,
            );
        }
    }
    let full_lookup = CombinedLookup {
        primary: &all_enums,
        fallback: defines,
    };
    evaluate_macro_lookup(name, &full_lookup).or(result)
}

fn normalize_macro_rel_path(path: &str) -> String {
    let norm = path.trim().replace('\\', "/");
    let stripped = norm.trim_start_matches("./");
    if cfg!(windows) {
        stripped.to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

/// Start a translation unit with external macros only. The directive scanner
/// applies the open buffer's defines in order, including its own header guard.
pub fn file_predefines(
    project: Arc<HashMap<String, MacroDef>>,
    path: &str,
) -> Arc<HashMap<String, MacroDef>> {
    let target = normalize_macro_rel_path(path);
    let matches_file = |def: &MacroDef| -> bool {
        if let SymbolOrigin::WorkspaceFile { ref rel_path } = def.origin {
            if normalize_macro_rel_path(rel_path) == target {
                return true;
            }
        }
        def.source_file
            .as_deref()
            .is_some_and(|sf| normalize_macro_rel_path(sf) == target)
    };
    if !project.values().any(matches_file) {
        return project;
    }
    let mut external = project;
    Arc::make_mut(&mut external).retain(|_, def| !matches_file(def));
    external
}

/// Strip C `//` and `/* ... */` comments from a single line while updating multi-line
/// block-comment state `in_block_comment`, preserving string and char literals.
fn strip_line_comments_stateful(s: &str, in_block_comment: &mut bool) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;
    let mut in_quote: Option<u8> = None;

    while i < bytes.len() {
        if *in_block_comment {
            if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                *in_block_comment = false;
                out.push(' ');
                i += 2;
                copy_from = i;
            } else {
                i += 1;
            }
            continue;
        }

        let b = bytes[i];
        if let Some(q) = in_quote {
            if b == b'\\' && i + 1 < bytes.len() && bytes[i + 1].is_ascii() {
                i += 2;
                continue;
            }
            if b == q {
                in_quote = None;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            in_quote = Some(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'/' {
                out.push_str(&s[copy_from..i]);
                return out;
            }
            if bytes[i + 1] == b'*' {
                out.push_str(&s[copy_from..i]);
                *in_block_comment = true;
                i += 2;
                continue;
            }
        }
        i += 1;
    }

    if !*in_block_comment {
        out.push_str(&s[copy_from..]);
    }
    out
}

fn is_valid_c_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && is_ident_start(bytes[0])
        && bytes[1..].iter().all(|&b| is_ident_continue(b))
}

fn parse_directive_from_uncommented(uncommented: &str) -> Option<(&str, &str)> {
    let trimmed = uncommented.trim();
    let rest = trimmed.strip_prefix('#')?.trim_start();
    if rest.is_empty() {
        return None;
    }
    match rest.find(char::is_whitespace) {
        Some(pos) => Some((&rest[..pos], rest[pos..].trim())),
        None => Some((rest, "")),
    }
}

/// Extract the guard identifier from `#ifndef GUARD`, `#if !defined(GUARD)`, or `#if !defined GUARD`.
fn extract_ifndef_guard_ident<'a>(directive: &str, arg: &'a str) -> Option<&'a str> {
    if directive == "ifndef" {
        let mut parts = arg.split_whitespace();
        let ident = parts.next()?;
        if parts.next().is_some() {
            return None;
        }
        return is_valid_c_ident(ident).then_some(ident);
    }
    if directive == "if" {
        let s = arg.trim();
        let mut rest = s.strip_prefix('!')?.trim_start();
        if let Some(inner) = rest.strip_prefix('(').and_then(|r| r.strip_suffix(')')) {
            rest = inner.trim();
        }
        let after_def = rest.strip_prefix("defined")?;
        if after_def
            .as_bytes()
            .first()
            .is_some_and(|&b| is_ident_continue(b))
        {
            return None;
        }
        let tail = after_def.trim();
        let ident = if let Some(inner) = tail.strip_prefix('(').and_then(|r| r.strip_suffix(')')) {
            inner.trim()
        } else {
            tail
        };
        return is_valid_c_ident(ident).then_some(ident);
    }
    None
}

/// Returns `Some(is_empty_body)` when `#define` argument defines object-like macro `guard_name`.
fn matches_object_like_define(arg: &str, guard_name: &str) -> Option<bool> {
    let trimmed = arg.trim_start();
    let after = trimmed.strip_prefix(guard_name)?;
    if after.is_empty() {
        return Some(true);
    }
    let next = after.as_bytes()[0];
    if next == b'(' || is_ident_continue(next) {
        return None;
    }
    Some(after.trim().is_empty())
}

fn looks_like_header_guard_name(ident: &str) -> bool {
    let trimmed = ident.trim_matches('_');
    if trimmed.is_empty() {
        return false;
    }
    let upper = trimmed.to_ascii_uppercase();
    upper.ends_with("_H")
        || upper.ends_with("_HPP")
        || upper.ends_with("_HH")
        || upper.ends_with("_HXX")
        || upper.ends_with("_INC")
        || upper.ends_with("_INCLUDED")
        || upper.ends_with("_GUARD")
}

/// Detect whether a top-level `#ifndef GUARD` / `#if !defined(GUARD)` at `lines[start_idx]`
/// is a C/C++ header include guard (`#ifndef GUARD` immediately followed by `#define GUARD`,
/// with no `#else`/`#elif` on the guard frame, wrapping header content or an empty `*_H` skeleton).
///
/// Crucially distinguishes real include guards from single-constant overridable defaults such as:
/// ```c
/// #ifndef UART_BAUD
/// #define UART_BAUD 115200
/// #endif
/// ```
/// which have a non-empty value and no other guarded declarations, so external `-DUART_BAUD=...`
/// still accurately dims the fallback default.
fn is_include_guard_at(
    lines: &[&str],
    start_idx: usize,
    guard_name: &str,
    in_block_comment_after_start: bool,
) -> bool {
    let mut in_block_comment = in_block_comment_after_start;
    let mut depth = 1usize;
    let mut seen_self_define = false;
    let mut self_define_empty = false;
    let mut has_other_content = false;

    for raw_line in &lines[start_idx + 1..] {
        let uncommented = strip_line_comments_stateful(raw_line, &mut in_block_comment);
        let trimmed = uncommented.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((dir, arg)) = parse_directive_from_uncommented(trimmed) {
            match dir {
                "if" | "ifdef" | "ifndef" => {
                    if !seen_self_define {
                        return false;
                    }
                    depth += 1;
                    has_other_content = true;
                }
                "else" | "elif" => {
                    if depth == 1 {
                        return false;
                    }
                }
                "endif" => {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                "define" if depth == 1 && !seen_self_define => {
                    let Some(is_empty) = matches_object_like_define(arg, guard_name) else {
                        return false;
                    };
                    seen_self_define = true;
                    self_define_empty = is_empty;
                }
                _ => {
                    if !seen_self_define {
                        return false;
                    }
                    has_other_content = true;
                }
            }
        } else {
            if !seen_self_define {
                return false;
            }
            has_other_content = true;
        }
    }

    if !seen_self_define {
        return false;
    }
    has_other_content || (self_define_empty && looks_like_header_guard_name(guard_name))
}

/// Detect the top-level C/C++ header include guard identifier (`#ifndef GUARD` / `#if !defined(GUARD)`
/// immediately followed by `#define GUARD`) if `code` begins with one after optional comments/blank lines.
pub fn detect_header_guard(code: &str) -> Option<String> {
    if !code.contains('#') {
        return None;
    }
    let lines: Vec<&str> = code.lines().collect();
    let mut in_block_comment = false;
    for (idx, raw_line) in lines.iter().enumerate() {
        let uncommented = strip_line_comments_stateful(raw_line, &mut in_block_comment);
        let trimmed = uncommented.trim();
        if trimmed.is_empty() {
            continue;
        }
        let (dir, arg) = parse_directive_from_uncommented(trimmed)?;
        let guard = extract_ifndef_guard_ident(dir, arg)?;
        return is_include_guard_at(&lines, idx, guard, in_block_comment)
            .then(|| guard.to_string());
    }
    None
}

/// Analyze `#if` / `#ifdef` / `#ifndef` / `#elif` / `#else` / `#endif` directives in `code`
/// and return 1-based inactive line ranges for CodeMirror dimming.
pub fn find_inactive_regions<L: MacroLookup + ?Sized>(
    code: &str,
    project_defines: &L,
) -> Vec<InactiveRegion> {
    if !code.contains('#') {
        return Vec::new();
    }

    #[derive(Debug, Clone)]
    struct Frame {
        parent_active: bool,
        branch_taken: bool,
        currently_active: bool,
        inactive_start: Option<usize>,
        condition: String,
    }

    let lines: Vec<&str> = code.lines().collect();
    let mut local_overrides: HashMap<String, Option<MacroDef>> = HashMap::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut regions: Vec<InactiveRegion> = Vec::new();
    let mut in_block_comment = false;

    let is_active = |st: &[Frame]| st.last().map(|f| f.currently_active).unwrap_or(true);

    for (idx, raw_line) in lines.iter().enumerate() {
        let line_no = idx + 1;
        let uncommented = strip_line_comments_stateful(raw_line, &mut in_block_comment);
        let Some((directive, arg)) = parse_directive_from_uncommented(&uncommented) else {
            continue;
        };

        match directive {
            "ifdef" | "ifndef" | "if" => {
                let parent_active = is_active(&stack);
                let cond_true = if !parent_active {
                    false
                } else {
                    let lookup = OverlayLookup {
                        base: project_defines,
                        overrides: &local_overrides,
                    };
                    let raw_true = match directive {
                        "ifdef" => lookup.has_macro(arg.split_whitespace().next().unwrap_or("")),
                        "ifndef" => !lookup.has_macro(arg.split_whitespace().next().unwrap_or("")),
                        "if" => eval_preproc_condition(arg, &lookup),
                        _ => true,
                    };
                    if !raw_true && stack.is_empty() {
                        extract_ifndef_guard_ident(directive, arg).is_some_and(|guard| {
                            is_include_guard_at(&lines, idx, guard, in_block_comment)
                        })
                    } else {
                        raw_true
                    }
                };
                let cur_active = parent_active && cond_true;
                stack.push(Frame {
                    parent_active,
                    branch_taken: cond_true,
                    currently_active: cur_active,
                    inactive_start: if parent_active && !cur_active {
                        Some(line_no + 1)
                    } else {
                        None
                    },
                    condition: format!("#{directive} {arg}").trim().to_string(),
                });
            }
            "elif" => {
                if let Some(frame) = stack.last_mut() {
                    if let Some(s) = frame.inactive_start.take() {
                        if line_no > s {
                            regions.push(InactiveRegion {
                                start_line: s,
                                end_line: line_no - 1,
                                condition: frame.condition.clone(),
                            });
                        }
                    }
                    let lookup = OverlayLookup {
                        base: project_defines,
                        overrides: &local_overrides,
                    };
                    let cond_true = frame.parent_active
                        && !frame.branch_taken
                        && eval_preproc_condition(arg, &lookup);
                    if cond_true {
                        frame.branch_taken = true;
                    }
                    frame.currently_active = cond_true;
                    frame.condition = format!("#elif {arg}");
                    if frame.parent_active && !frame.currently_active {
                        frame.inactive_start = Some(line_no + 1);
                    }
                }
            }
            "else" => {
                if let Some(frame) = stack.last_mut() {
                    if let Some(s) = frame.inactive_start.take() {
                        if line_no > s {
                            regions.push(InactiveRegion {
                                start_line: s,
                                end_line: line_no - 1,
                                condition: frame.condition.clone(),
                            });
                        }
                    }
                    frame.currently_active = frame.parent_active && !frame.branch_taken;
                    frame.branch_taken = true;
                    frame.condition = format!("#else ({})", frame.condition);
                    if frame.parent_active && !frame.currently_active {
                        frame.inactive_start = Some(line_no + 1);
                    }
                }
            }
            "endif" => {
                if let Some(frame) = stack.pop() {
                    if let Some(s) = frame.inactive_start {
                        if line_no > s {
                            regions.push(InactiveRegion {
                                start_line: s,
                                end_line: line_no - 1,
                                condition: frame.condition,
                            });
                        }
                    }
                }
            }
            "define" if is_active(&stack) => {
                for item in parse_cached_defines_from_str(raw_line) {
                    local_overrides.insert(
                        item.name.clone(),
                        Some(MacroDef {
                            name: item.name,
                            params: item.params,
                            body: item.body,
                            origin: SymbolOrigin::CurrentSnippet,
                            source_file: None,
                            source_line: Some(line_no),
                        }),
                    );
                }
            }
            "undef" if is_active(&stack) => {
                let sym = arg.split_whitespace().next().unwrap_or("");
                if !sym.is_empty() {
                    local_overrides.insert(sym.to_string(), None);
                }
            }
            _ => {}
        }
    }

    regions.sort_by_key(|r| (r.start_line, r.end_line));
    regions
}

fn replace_undef_idents_for_if(expanded: &str) -> String {
    let bytes = expanded.as_bytes();
    let mut out = String::with_capacity(expanded.len());
    let mut last = 0usize;
    let mut i = 0usize;
    let mut prev_is_word = false;

    while i < bytes.len() {
        let b = bytes[i];
        if !prev_is_word && is_ident_start(b) {
            let start = i;
            i += 1;
            while i < bytes.len() && is_ident_continue(bytes[i]) {
                i += 1;
            }
            let ident = &expanded[start..i];
            out.push_str(&expanded[last..start]);
            out.push_str(match ident {
                "true" => "1",
                "false" => "0",
                _ => "0",
            });
            last = i;
            prev_is_word = true;
        } else {
            prev_is_word = is_ident_continue(b);
            i += 1;
        }
    }
    if last == 0 {
        expanded.to_string()
    } else {
        out.push_str(&expanded[last..]);
        out
    }
}

fn eval_preproc_condition<L: MacroLookup + ?Sized>(expr: &str, defines: &L) -> bool {
    let resolved_defined: std::borrow::Cow<'_, str> = if expr.contains("defined") {
        let step1 = defined_paren_re().replace_all(expr, |caps: &regex::Captures| {
            if defines.has_macro(&caps[1]) {
                "1"
            } else {
                "0"
            }
        });
        let step2 = defined_bare_re().replace_all(&step1, |caps: &regex::Captures| {
            if defines.has_macro(&caps[1]) {
                "1"
            } else {
                "0"
            }
        });
        std::borrow::Cow::Owned(step2.into_owned())
    } else {
        std::borrow::Cow::Borrowed(expr)
    };

    let mut visiting = HashSet::new();
    let expanded = expand_macro_expr_lookup(&resolved_defined, defines, 0, &mut visiting);
    let numeric_ready = replace_undef_idents_for_if(&expanded);

    eval_c_const_expr(&numeric_ready).map(|v| v != 0).unwrap_or(true)
}

// ==================== Recursive-Descent C Constant Integer Expression Evaluator ====================

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Num(i128),
    LParen,
    RParen,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Tilde,
    Bang,
    Amp,
    Pipe,
    Caret,
    Shl,
    Shr,
    AndAnd,
    OrOr,
    EqEq,
    NotEq,
    Lt,
    Le,
    Gt,
    Ge,
    Question,
    Colon,
}

fn tokenize_c_expr(input: &str) -> Option<Vec<Tok>> {
    let bytes = input.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        let c = bytes[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Skip simple C integer casts like `(uint32_t)` or `(int)`
        if c == b'(' {
            let rem = &input[i + 1..];
            if let Some(close) = rem.find(')') {
                let inner = rem[..close].trim();
                if matches!(
                    inner,
                    "uint8_t"
                        | "uint16_t"
                        | "uint32_t"
                        | "uint64_t"
                        | "int8_t"
                        | "int16_t"
                        | "int32_t"
                        | "int64_t"
                        | "unsigned"
                        | "unsigned int"
                        | "unsigned long"
                        | "int"
                        | "long"
                ) {
                    i += close + 2;
                    continue;
                }
            }
            out.push(Tok::LParen);
            i += 1;
            continue;
        }
        if c.is_ascii_digit() {
            let start = i;
            if c == b'0' && i + 1 < bytes.len() && matches!(bytes[i + 1], b'x' | b'X') {
                i += 2;
                while i < bytes.len() && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
                    i += 1;
                }
                let digits = input[start + 2..i].replace('_', "");
                let val = i128::from_str_radix(&digits, 16).ok()?;
                while i < bytes.len() && matches!(bytes[i], b'u' | b'U' | b'l' | b'L') {
                    i += 1;
                }
                out.push(Tok::Num(val));
                continue;
            }
            if c == b'0' && i + 1 < bytes.len() && matches!(bytes[i + 1], b'b' | b'B') {
                i += 2;
                while i < bytes.len() && matches!(bytes[i], b'0' | b'1' | b'_') {
                    i += 1;
                }
                let digits = input[start + 2..i].replace('_', "");
                let val = i128::from_str_radix(&digits, 2).ok()?;
                while i < bytes.len() && matches!(bytes[i], b'u' | b'U' | b'l' | b'L') {
                    i += 1;
                }
                out.push(Tok::Num(val));
                continue;
            }
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                i += 1;
            }
            let digits = input[start..i].replace('_', "");
            let val = if digits.starts_with('0') && digits.len() > 1 {
                i128::from_str_radix(&digits[1..], 8).ok()?
            } else {
                digits.parse::<i128>().ok()?
            };
            while i < bytes.len() && matches!(bytes[i], b'u' | b'U' | b'l' | b'L') {
                i += 1;
            }
            out.push(Tok::Num(val));
            continue;
        }
        // Two-char operators
        let two = if i + 1 < bytes.len() {
            Some(&bytes[i..i + 2])
        } else {
            None
        };
        if let Some(pair) = two {
            let tok = match pair {
                b"<<" => Some(Tok::Shl),
                b">>" => Some(Tok::Shr),
                b"&&" => Some(Tok::AndAnd),
                b"||" => Some(Tok::OrOr),
                b"==" => Some(Tok::EqEq),
                b"!=" => Some(Tok::NotEq),
                b"<=" => Some(Tok::Le),
                b">=" => Some(Tok::Ge),
                _ => None,
            };
            if let Some(t) = tok {
                out.push(t);
                i += 2;
                continue;
            }
        }
        let tok = match c {
            b')' => Tok::RParen,
            b'+' => Tok::Plus,
            b'-' => Tok::Minus,
            b'*' => Tok::Star,
            b'/' => Tok::Slash,
            b'%' => Tok::Percent,
            b'~' => Tok::Tilde,
            b'!' => Tok::Bang,
            b'&' => Tok::Amp,
            b'|' => Tok::Pipe,
            b'^' => Tok::Caret,
            b'<' => Tok::Lt,
            b'>' => Tok::Gt,
            b'?' => Tok::Question,
            b':' => Tok::Colon,
            _ => return None,
        };
        out.push(tok);
        i += 1;
    }

    Some(out)
}

struct ExprParser<'a> {
    toks: &'a [Tok],
    pos: usize,
}

impl<'a> ExprParser<'a> {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }
    fn next(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos)?.clone();
        self.pos += 1;
        Some(t)
    }

    fn parse_ternary(&mut self) -> Option<i128> {
        let cond = self.parse_or_or()?;
        if matches!(self.peek(), Some(Tok::Question)) {
            self.next();
            let then_v = self.parse_ternary()?;
            if !matches!(self.next(), Some(Tok::Colon)) {
                return None;
            }
            let else_v = self.parse_ternary()?;
            return Some(if cond != 0 { then_v } else { else_v });
        }
        Some(cond)
    }

    fn parse_or_or(&mut self) -> Option<i128> {
        let mut lhs = self.parse_and_and()?;
        while matches!(self.peek(), Some(Tok::OrOr)) {
            self.next();
            let rhs = self.parse_and_and()?;
            lhs = if lhs != 0 || rhs != 0 { 1 } else { 0 };
        }
        Some(lhs)
    }

    fn parse_and_and(&mut self) -> Option<i128> {
        let mut lhs = self.parse_bitor()?;
        while matches!(self.peek(), Some(Tok::AndAnd)) {
            self.next();
            let rhs = self.parse_bitor()?;
            lhs = if lhs != 0 && rhs != 0 { 1 } else { 0 };
        }
        Some(lhs)
    }

    fn parse_bitor(&mut self) -> Option<i128> {
        let mut lhs = self.parse_bitxor()?;
        while matches!(self.peek(), Some(Tok::Pipe)) {
            self.next();
            lhs |= self.parse_bitxor()?;
        }
        Some(lhs)
    }

    fn parse_bitxor(&mut self) -> Option<i128> {
        let mut lhs = self.parse_bitand()?;
        while matches!(self.peek(), Some(Tok::Caret)) {
            self.next();
            lhs ^= self.parse_bitand()?;
        }
        Some(lhs)
    }

    fn parse_bitand(&mut self) -> Option<i128> {
        let mut lhs = self.parse_eq()?;
        while matches!(self.peek(), Some(Tok::Amp)) {
            self.next();
            lhs &= self.parse_eq()?;
        }
        Some(lhs)
    }

    fn parse_eq(&mut self) -> Option<i128> {
        let mut lhs = self.parse_rel()?;
        loop {
            match self.peek() {
                Some(Tok::EqEq) => {
                    self.next();
                    lhs = i128::from(lhs == self.parse_rel()?);
                }
                Some(Tok::NotEq) => {
                    self.next();
                    lhs = i128::from(lhs != self.parse_rel()?);
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_rel(&mut self) -> Option<i128> {
        let mut lhs = self.parse_shift()?;
        loop {
            match self.peek() {
                Some(Tok::Lt) => {
                    self.next();
                    lhs = i128::from(lhs < self.parse_shift()?);
                }
                Some(Tok::Le) => {
                    self.next();
                    lhs = i128::from(lhs <= self.parse_shift()?);
                }
                Some(Tok::Gt) => {
                    self.next();
                    lhs = i128::from(lhs > self.parse_shift()?);
                }
                Some(Tok::Ge) => {
                    self.next();
                    lhs = i128::from(lhs >= self.parse_shift()?);
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_shift(&mut self) -> Option<i128> {
        let mut lhs = self.parse_add()?;
        loop {
            match self.peek() {
                Some(Tok::Shl) => {
                    self.next();
                    let r = self.parse_add()?;
                    if !(0..=63).contains(&r) {
                        return None;
                    }
                    lhs = lhs.wrapping_shl(r as u32);
                }
                Some(Tok::Shr) => {
                    self.next();
                    let r = self.parse_add()?;
                    if !(0..=63).contains(&r) {
                        return None;
                    }
                    lhs = lhs.wrapping_shr(r as u32);
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_add(&mut self) -> Option<i128> {
        let mut lhs = self.parse_mul()?;
        loop {
            match self.peek() {
                Some(Tok::Plus) => {
                    self.next();
                    lhs = lhs.checked_add(self.parse_mul()?)?;
                }
                Some(Tok::Minus) => {
                    self.next();
                    lhs = lhs.checked_sub(self.parse_mul()?)?;
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_mul(&mut self) -> Option<i128> {
        let mut lhs = self.parse_unary()?;
        loop {
            match self.peek() {
                Some(Tok::Star) => {
                    self.next();
                    lhs = lhs.checked_mul(self.parse_unary()?)?;
                }
                Some(Tok::Slash) => {
                    self.next();
                    let r = self.parse_unary()?;
                    if r == 0 {
                        return None;
                    }
                    lhs = lhs.checked_div(r)?;
                }
                Some(Tok::Percent) => {
                    self.next();
                    let r = self.parse_unary()?;
                    if r == 0 {
                        return None;
                    }
                    lhs = lhs.checked_rem(r)?;
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_unary(&mut self) -> Option<i128> {
        match self.peek() {
            Some(Tok::Plus) => {
                self.next();
                self.parse_unary()
            }
            Some(Tok::Minus) => {
                self.next();
                Some(-self.parse_unary()?)
            }
            Some(Tok::Tilde) => {
                self.next();
                let v = self.parse_unary()?;
                // Preserve 32-bit unsigned register mask ergonomics for 0..=u32::MAX (e.g. `~(1U << 3)` -> `0xFFFF_FFF7`),
                // while keeping full 64-bit precision for negative or >32-bit values (e.g. `~(1ULL << 40)`).
                if (0..=u32::MAX as i128).contains(&v) {
                    Some((!v) & 0xFFFF_FFFF)
                } else {
                    Some(!v)
                }
            }
            Some(Tok::Bang) => {
                self.next();
                Some(if self.parse_unary()? == 0 { 1 } else { 0 })
            }
            _ => self.parse_primary(),
        }
    }

    fn parse_primary(&mut self) -> Option<i128> {
        match self.next()? {
            Tok::Num(n) => Some(n),
            Tok::LParen => {
                let v = self.parse_ternary()?;
                if !matches!(self.next(), Some(Tok::RParen)) {
                    return None;
                }
                Some(v)
            }
            _ => None,
        }
    }
}

pub fn eval_c_const_expr(expr: &str) -> Option<i128> {
    let toks = tokenize_c_expr(expr)?;
    if toks.is_empty() {
        return None;
    }
    let mut parser = ExprParser { toks: &toks, pos: 0 };
    let val = parser.parse_ternary()?;
    if parser.pos != toks.len() {
        return None;
    }
    Some(val)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_nested_macros_and_evaluates_bitmasks() {
        let src = r#"
#define APB2_CLK_HZ    84000000U
#define UART_BAUD_DEF  115200U
#define USART_CR1_UE   (1U << 13)
#define USART_CR1_TE   (1U << 3)
#define USART_CR1_RE   (1U << 2)
#define USART_CR1_INIT (USART_CR1_UE | USART_CR1_TE | USART_CR1_RE)
"#;
        let mut defs = HashMap::new();
        parse_defines_from_source(src, Some("uart.h"), &mut defs);

        let res = evaluate_macro("USART_CR1_INIT", &defs).unwrap();
        assert_eq!(res.numeric_value, Some(0x200C));
        assert_eq!(res.hex_value.as_deref(), Some("0x200C"));
    }

    #[test]
    fn evaluates_c_enum_constants_with_explicit_and_implicit_values() {
        let src = r#"
#define FLAG_BASE (1U << 3)
typedef enum {
    FOC_MODE_IDLE = 0,
    FOC_MODE_CALIB_OFFSET,
    FOC_MODE_OPEN_LOOP,
    FOC_MODE_FLAG = (FLAG_BASE | 0x02),
    FOC_MODE_AFTER_FLAG
} FocMode_t;
"#;
        let mut defs = HashMap::new();
        parse_defines_from_source(src, Some("foc_types.h"), &mut defs);
        let mut enums = HashMap::new();
        parse_enum_constants_from_source(src, Some("foc_types.h"), &defs, &mut enums);

        let mut combined = defs.clone();
        for (k, v) in enums {
            combined.insert(k, v);
        }
        let open_loop = evaluate_macro("FOC_MODE_OPEN_LOOP", &combined).unwrap();
        assert_eq!(open_loop.numeric_value, Some(2));
        assert_eq!(open_loop.hex_value.as_deref(), Some("0x2"));
        assert_eq!(open_loop.source_line, Some(6));

        let flag = evaluate_macro("FOC_MODE_FLAG", &combined).unwrap();
        assert_eq!(flag.numeric_value, Some(0x0A));
        let after = evaluate_macro("FOC_MODE_AFTER_FLAG", &combined).unwrap();
        assert_eq!(after.numeric_value, Some(0x0B));
    }

    #[test]
    fn header_guard_is_not_predefined_by_its_own_cached_file() {
        let path = "inc/pins.h";
        let code = "#ifndef PINS_H\n#define PINS_H\n#if 0\nint off;\n#endif\nint on;\n#endif\n";
        let mut defs = HashMap::new();
        parse_defines_from_source(code, Some(path), &mut defs);
        parse_defines_from_source("#define CLOCK 1", Some("board.h"), &mut defs);
        let cached = Arc::new(defs);
        let external = file_predefines(Arc::clone(&cached), path);
        assert!(external.contains_key("CLOCK"));
        assert!(cached.contains_key("PINS_H"));
        let regions = find_inactive_regions(code, &external);
        assert_eq!(regions.len(), 1);
        assert_eq!((regions[0].start_line, regions[0].end_line), (4, 4));
    }

    #[test]
    fn detects_inactive_conditional_compilation_regions() {
        let mut defs = HashMap::new();
        defs.insert(
            "USE_HAL_DRIVER".to_string(),
            MacroDef {
                name: "USE_HAL_DRIVER".to_string(),
                params: None,
                body: "1".to_string(),
                origin: SymbolOrigin::CliDefine,
                source_file: None,
                source_line: None,
            },
        );

        let code = r#"void init(void) {
#if 0
    legacy_polling_rx();
#endif
#ifdef USE_HAL_DRIVER
    hal_dma_start();
#else
    bare_metal_rx();
#endif
}
"#;
        let inactive = find_inactive_regions(code, &defs);
        assert_eq!(inactive.len(), 2);
        assert_eq!(inactive[0].start_line, 3);
        assert_eq!(inactive[0].end_line, 3);
        assert_eq!(inactive[1].start_line, 8);
        assert_eq!(inactive[1].end_line, 8);
    }

    #[test]
    fn preserves_string_urls_inline_block_comments_64bit_not_and_normalized_predefines() {
        let src = r#"
#define API_URL "https://example.com/v1" // trailing comment
#define INLINE_VAL /* offset */ 42U /* end */
#define BIT40 (1ULL << 40)
#define MASK64 (~BIT40)
#define MASK32 (~(1U << 3))
"#;
        let mut defs = HashMap::new();
        parse_defines_from_source(src, Some("inc/cfg.h"), &mut defs);

        let url = evaluate_macro("API_URL", &defs).unwrap();
        assert_eq!(url.raw_body, "\"https://example.com/v1\"");

        let val = evaluate_macro("INLINE_VAL", &defs).unwrap();
        assert_eq!(val.numeric_value, Some(42));

        let m32 = evaluate_macro("MASK32", &defs).unwrap();
        assert_eq!(m32.numeric_value, Some(0xFFFF_FFF7));

        let m64 = evaluate_macro("MASK64", &defs).unwrap();
        assert_eq!(m64.numeric_value, Some(!(1i64 << 40)));

        // Windows backslash / `./` path normalization in file_predefines
        let shared = Arc::new(defs);
        let stripped = file_predefines(Arc::clone(&shared), r".\inc\cfg.h");
        assert!(!stripped.contains_key("INLINE_VAL"));
    }

    #[test]
    fn collects_indented_hash_define_directives_in_headers_and_snippets() {
        let dir = tempfile::tempdir().unwrap();
        let hdr = dir.path().join("hal_cfg.h");
        std::fs::write(&hdr, "#ifdef STM32F4\n#  define HAL_TICK_HZ 1000U\n#endif\n").unwrap();

        let defs = collect_defines_for_scope(
            Some(dir.path()),
            None,
            &[],
            Some("#\tdefine PEER_MASK (1U << 4)"),
            Some("#  define LOCAL_DIV 8U"),
        );
        assert_eq!(evaluate_macro("HAL_TICK_HZ", &defs).unwrap().numeric_value, Some(1000));
        assert_eq!(evaluate_macro("PEER_MASK", &defs).unwrap().numeric_value, Some(16));
        assert_eq!(evaluate_macro("LOCAL_DIV", &defs).unwrap().numeric_value, Some(8));
    }

    #[test]
    fn header_include_guards_stay_active_even_when_predefined_while_defaults_and_inner_ifs_work() {
        // External workspace / peer defines already contain APP_H, __DRV_H__, and UART_BAUD=9600.
        let mut external = HashMap::new();
        parse_defines_from_source(
            "#define APP_H\n#define __DRV_H__ 1\n#define UART_BAUD 9600\n",
            Some("Core/Inc/app.h"),
            &mut external,
        );

        // 1. Standard `#ifndef APP_H` / `#define APP_H` header block (even with inner `#if 0`)
        let app_h = r#"/*
 * #if 0 (commented directive must be ignored)
 */
#ifndef APP_H
#define APP_H

#include "main.h"
typedef enum {
    DISP_DEVICE = 0, /* 设备信息页 */
    DISP_NUM
} DispPage_t;
#if 0
void dead_helper(void);
#endif
void App_Init(void);
#endif
"#;
        let regions = find_inactive_regions(app_h, &external);
        assert_eq!(regions.len(), 1);
        assert_eq!((regions[0].start_line, regions[0].end_line), (13, 13));

        // 2. `#if !defined(__DRV_H__)` style guard with non-empty guard value + real declarations
        let drv_h = "#if !defined(__DRV_H__)\n#define __DRV_H__ 1\nvoid Drv_Init(void);\n#endif\n";
        assert!(find_inactive_regions(drv_h, &external).is_empty());

        // 3. Overridable default macro (`#ifndef UART_BAUD` + `#define UART_BAUD 115200` only)
        //    MUST still dim when externally overridden by `UART_BAUD=9600`, and stay active when not.
        let default_macro = "#ifndef UART_BAUD\n#define UART_BAUD 115200\n#endif\n";
        let overridden = find_inactive_regions(default_macro, &external);
        assert_eq!(overridden.len(), 1);
        assert_eq!((overridden[0].start_line, overridden[0].end_line), (2, 2));

        let not_overridden = find_inactive_regions(default_macro, &HashMap::new());
        assert!(not_overridden.is_empty());

        // 4. Empty header skeleton being typed (`#ifndef MY_APP_H` / `#define MY_APP_H` / `#endif`)
        let mut skeleton_ext = HashMap::new();
        parse_defines_from_source("#define MY_APP_H\n", Some("other/my_app.h"), &mut skeleton_ext);
        let skeleton = "#ifndef MY_APP_H\n#define MY_APP_H\n\n#endif\n";
        assert!(find_inactive_regions(skeleton, &skeleton_ext).is_empty());

        // 5. `#ifndef` with `#else` is NOT an include guard -> evaluates normally
        let with_else = "#ifndef APP_H\n#define APP_H\nint a;\n#else\nint b;\n#endif\n";
        let else_regions = find_inactive_regions(with_else, &external);
        assert_eq!(else_regions.len(), 1);
        assert_eq!((else_regions[0].start_line, else_regions[0].end_line), (2, 3));
    }
}
