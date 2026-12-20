use crate::cache::CachedSymbol;
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub fn is_asm_lang(lang: &str) -> bool {
    matches!(
        lang.trim().to_ascii_lowercase().as_str(),
        "asm" | "s" | "a51" | "armasm" | "gas"
    )
}

pub fn is_linker_lang(lang: &str) -> bool {
    matches!(
        lang.trim().to_ascii_lowercase().as_str(),
        "ld" | "lds" | "linker" | "icf" | "sct"
    )
}

pub fn is_asm_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("s")
                || ext.eq_ignore_ascii_case("asm")
                || ext.eq_ignore_ascii_case("a51")
        })
}

pub fn is_linker_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("ld")
                || ext.eq_ignore_ascii_case("lds")
                || ext.eq_ignore_ascii_case("icf")
                || ext.eq_ignore_ascii_case("sct")
        })
}

#[inline]
pub(crate) fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
pub(crate) fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

pub(crate) fn is_valid_ident(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty() && is_ident_start(bytes[0]) && bytes.iter().all(|&b| is_ident_continue(b))
}

/// GAS / ELF file-local label (`.Lenter_main`, `.Lbss_loop`, `.L0`).
/// Uppercase `L` avoids any collision with lowercase GAS directives (`.long`, `.loc`, `.lcomm`).
pub fn is_asm_local_label(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0] == b'.'
        && bytes[1] == b'L'
        && bytes[2..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
}

/// Find a GAS file-local `.L*:` label strictly within `content`, bounding its span up to
/// the next label, section switch, or `.size` boundary.
pub(crate) fn find_asm_local_label(content: &str, name: &str) -> Option<CachedSymbol> {
    if !is_asm_local_label(name) || !content.contains(name) {
        return None;
    }
    let raw_lines: Vec<&str> = content.lines().collect();
    let clean_lines = strip_comments_per_line(content, true);

    for (idx, line) in clean_lines.iter().enumerate() {
        let t = line.trim();
        let Some(colon_idx) = t.find(':') else {
            continue;
        };
        let head = &t[..colon_idx];
        if head != name {
            continue;
        }
        let line_no = idx + 1;
        let raw_sig = raw_lines.get(idx).copied().unwrap_or("").trim().to_string();
        let mut end_line = line_no;
        for j in (idx + 1)..clean_lines.len() {
            let jt = clean_lines[j].trim();
            if jt.is_empty() {
                continue;
            }
            let jl = jt.to_ascii_lowercase();
            let is_boundary = jl.starts_with(".section")
                || jl.starts_with(".size ")
                || jl.starts_with(".size\t")
                || jl == ".text"
                || jl == ".data"
                || jl == ".bss"
                || jt.find(':').is_some_and(|c| {
                    let h = &jt[..c];
                    is_valid_ident(h)
                        || is_asm_local_label(h)
                        || (!h.is_empty() && h.bytes().all(|b| b.is_ascii_digit()))
                });
            if is_boundary {
                break;
            }
            if !raw_lines[j].trim().is_empty() {
                end_line = j + 1;
            }
        }
        return Some(CachedSymbol {
            name: name.to_string(),
            kind: "label",
            start_line: line_no,
            end_line,
            signature: raw_sig,
        });
    }
    None
}

/// Strip comments from each line while preserving exact 1-based line alignment.
/// For ASM: handles `/* */`, `//`, `;`, `@`, and non-preprocessor `#` line comments.
/// For Linker Scripts: handles `/* */`, `//`, `;`.
pub(crate) fn strip_comments_per_line(content: &str, is_asm: bool) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_block = false;

    for raw_line in content.lines() {
        let bytes = raw_line.as_bytes();
        let mut clean = String::with_capacity(raw_line.len());
        let mut i = 0usize;
        let mut in_str: Option<u8> = None;
        let mut seen_non_ws = false;

        while i < bytes.len() {
            let b = bytes[i];
            if in_block {
                if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    in_block = false;
                    clean.push(' ');
                    clean.push(' ');
                    i += 2;
                } else {
                    clean.push(' ');
                    i += 1;
                }
                continue;
            }
            if let Some(q) = in_str {
                clean.push(b as char);
                if b == b'\\' && i + 1 < bytes.len() {
                    clean.push(bytes[i + 1] as char);
                    i += 2;
                    continue;
                }
                if b == q {
                    in_str = None;
                }
                i += 1;
                continue;
            }

            if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                in_block = true;
                clean.push(' ');
                clean.push(' ');
                i += 2;
                continue;
            }
            if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                break;
            }
            if b == b';' && (is_asm || !seen_non_ws) {
                break;
            }
            if is_asm && b == b'@' {
                break;
            }
            if is_asm && b == b'#' {
                if !seen_non_ws {
                    let rest = raw_line[i + 1..].trim_start();
                    let is_preproc = [
                        "include", "define", "undef", "ifdef", "ifndef", "if", "elif", "else",
                        "endif", "pragma", "error", "warning", "line",
                    ]
                    .iter()
                    .any(|kw| {
                        rest.starts_with(kw)
                            && rest
                                .as_bytes()
                                .get(kw.len())
                                .map_or(true, |&c| !is_ident_continue(c))
                    });
                    if !is_preproc {
                        break;
                    }
                } else {
                    // Mid-line `#` followed by whitespace, EOL, or another `#` is a RISC-V/GAS comment;
                    // `#0x20`, `#1`, `#CONST`, `#(...)` are ARM immediates.
                    let next = bytes.get(i + 1).copied();
                    if matches!(next, None | Some(b' ') | Some(b'\t') | Some(b'#')) {
                        break;
                    }
                }
            }
            if b == b'"' || b == b'\'' {
                in_str = Some(b);
                seen_non_ws = true;
                clean.push(b as char);
                i += 1;
                continue;
            }
            if !b.is_ascii_whitespace() {
                seen_non_ws = true;
            }
            // Safe because raw_line is valid UTF-8 and we only inspect ASCII delimiters
            if b < 0x80 {
                clean.push(b as char);
                i += 1;
            } else {
                let ch = raw_line[i..].chars().next().unwrap();
                clean.push(ch);
                i += ch.len_utf8();
            }
        }
        out.push(clean);
    }
    out
}

fn is_asm_data_directive_line(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    let first = lower.split_whitespace().next().unwrap_or("");
    matches!(
        first,
        ".word"
            | ".long"
            | ".int"
            | ".short"
            | ".hword"
            | ".2byte"
            | ".4byte"
            | ".8byte"
            | ".quad"
            | ".byte"
            | ".ascii"
            | ".asciz"
            | ".string"
            | ".space"
            | ".zero"
            | ".skip"
            | ".fill"
            | ".float"
            | ".double"
            | "dcd"
            | "dcdu"
            | "dcw"
            | "dcwu"
            | "dcb"
            | "dcq"
            | "dcqu"
            | "dcfd"
            | "dcfs"
            | "space"
            | "fill"
            | "db"
            | "dw"
            | "ds"
    )
}

fn is_asm_reserved_label_word(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "area"
            | "export"
            | "import"
            | "extern"
            | "global"
            | "proc"
            | "endp"
            | "entry"
            | "end"
            | "equ"
            | "dcd"
            | "dcw"
            | "dcb"
            | "dcq"
            | "space"
            | "fill"
            | "align"
            | "preserve8"
            | "require8"
            | "thumb"
            | "arm"
            | "code"
            | "data"
            | "readonly"
            | "readwrite"
            | "noinit"
            | "macro"
            | "mend"
            | "if"
            | "else"
            | "elif"
            | "endif"
            | "include"
            | "get"
            | "ltorg"
            | "pool"
    )
}

fn parse_gas_type_directive(trimmed: &str) -> Option<(String, &'static str)> {
    let rest = trimmed.strip_prefix(".type")?.trim_start();
    if rest.is_empty() || !trimmed.as_bytes().get(5).is_some_and(|b| b.is_ascii_whitespace()) {
        return None;
    }
    let (sym, ty) = rest.split_once(',')?;
    let sym = sym.trim();
    if !is_valid_ident(sym) {
        return None;
    }
    let ty_l = ty.trim().to_ascii_lowercase();
    if ty_l.contains("function") {
        Some((sym.to_string(), "function"))
    } else if ty_l.contains("object") {
        Some((sym.to_string(), "variable"))
    } else {
        None
    }
}

fn parse_gas_size_directive(trimmed: &str) -> Option<String> {
    let rest = trimmed.strip_prefix(".size")?.trim_start();
    if rest.is_empty() || !trimmed.as_bytes().get(5).is_some_and(|b| b.is_ascii_whitespace()) {
        return None;
    }
    let (sym, _) = rest.split_once(',')?;
    let sym = sym.trim();
    if is_valid_ident(sym) {
        Some(sym.to_string())
    } else {
        None
    }
}

/// Extract top-level symbols from GAS / Keil ARMASM / RISC-V / 8051 assembly source.
pub(crate) fn extract_asm_symbols(content: &str) -> Vec<CachedSymbol> {
    let raw_lines: Vec<&str> = content.lines().collect();
    let clean_lines = strip_comments_per_line(content, true);

    // Pre-pass: gather explicit `.type sym, %function/%object`, `.thumb_func`, and `.size sym, ...`
    let mut explicit_kinds: HashMap<String, &'static str> = HashMap::new();
    let mut size_end_lines: HashMap<String, usize> = HashMap::new();
    let mut thumb_func_lines: HashSet<usize> = HashSet::new();

    for (idx, line) in clean_lines.iter().enumerate() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Some((sym, kind)) = parse_gas_type_directive(t) {
            explicit_kinds.insert(sym, kind);
        } else if let Some(sym) = parse_gas_size_directive(t) {
            size_end_lines.insert(sym, idx + 1);
        } else if t.eq_ignore_ascii_case(".thumb_func")
            || t.to_ascii_lowercase().starts_with(".thumb_func ")
            || t.to_ascii_lowercase().starts_with(".thumb_func\t")
        {
            // Marks the next label definition as a Thumb function
            for j in (idx + 1)..clean_lines.len().min(idx + 5) {
                let nt = clean_lines[j].trim();
                if nt.is_empty() || nt.starts_with('.') {
                    continue;
                }
                thumb_func_lines.insert(j);
                break;
            }
        }
    }

    // Also pre-record all label line indices to bound block spans cleanly
    let mut top_boundary_lines: Vec<usize> = Vec::new();
    for (idx, line) in clean_lines.iter().enumerate() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Some(colon_idx) = t.find(':') {
            let head = &t[..colon_idx];
            if is_valid_ident(head) && !head.starts_with(".L") {
                top_boundary_lines.push(idx);
                continue;
            }
        }
        let lower = t.to_ascii_lowercase();
        if lower.starts_with(".section")
            || lower == ".text"
            || lower == ".data"
            || lower == ".bss"
            || lower.starts_with("area ")
            || lower.starts_with("area\t")
        {
            top_boundary_lines.push(idx);
        }
    }

    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for (idx, line) in clean_lines.iter().enumerate() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let line_no = idx + 1;
        let raw_sig = raw_lines.get(idx).copied().unwrap_or("").trim().to_string();

        // 1. Preprocessor `#define NAME ...` in `.S`
        if t.starts_with('#') {
            let rest = t[1..].trim_start();
            if let Some(after_def) = rest.strip_prefix("define") {
                if after_def
                    .as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_whitespace())
                {
                    let name = after_def
                        .trim_start()
                        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                        .next()
                        .unwrap_or("");
                    if is_valid_ident(name) && seen.insert(name.to_string()) {
                        out.push(CachedSymbol {
                            name: name.to_string(),
                            kind: "macro",
                            start_line: line_no,
                            end_line: line_no,
                            signature: raw_sig,
                        });
                    }
                }
            }
            continue;
        }

        // 2. GAS `.equ Name, Expr` / `.set Name, Expr` / `.equiv Name, Expr`
        let lower = t.to_ascii_lowercase();
        if lower.starts_with(".equ ")
            || lower.starts_with(".equ\t")
            || lower.starts_with(".set ")
            || lower.starts_with(".set\t")
            || lower.starts_with(".equiv ")
            || lower.starts_with(".equiv\t")
        {
            if let Some(rest) = t.split_once(|c: char| c.is_ascii_whitespace()).map(|(_, r)| r) {
                let name = rest.split(',').next().unwrap_or("").trim();
                if is_valid_ident(name) && seen.insert(name.to_string()) {
                    out.push(CachedSymbol {
                        name: name.to_string(),
                        kind: "macro",
                        start_line: line_no,
                        end_line: line_no,
                        signature: raw_sig,
                    });
                }
            }
            continue;
        }

        // 3. GAS `.macro Name ... .endm`
        if lower.starts_with(".macro ") || lower.starts_with(".macro\t") {
            let name = t
                .split_whitespace()
                .nth(1)
                .unwrap_or("")
                .trim_end_matches(',');
            if is_valid_ident(name) && seen.insert(name.to_string()) {
                let mut end_line = line_no;
                for j in (idx + 1)..clean_lines.len() {
                    let jt = clean_lines[j].trim().to_ascii_lowercase();
                    if jt == ".endm" || jt.starts_with(".endm ") || jt.starts_with(".endm\t") {
                        end_line = j + 1;
                        break;
                    }
                }
                out.push(CachedSymbol {
                    name: name.to_string(),
                    kind: "macro",
                    start_line: line_no,
                    end_line,
                    signature: raw_sig,
                });
            }
            continue;
        }

        // 4. Colon label definition (`Reset_Handler:`, `g_pfnVectors:`)
        if let Some(colon_idx) = t.find(':') {
            let head = &t[..colon_idx];
            if is_valid_ident(head) && !is_asm_reserved_label_word(head) {
                if seen.insert(head.to_string()) {
                    let kind = if let Some(&k) = explicit_kinds.get(head) {
                        k
                    } else if thumb_func_lines.contains(&idx) {
                        "function"
                    } else {
                        // Inspect same line after `:` or next non-empty line to distinguish data table vs code
                        let after = t[colon_idx + 1..].trim();
                        let first_body = if !after.is_empty() {
                            Some(after)
                        } else {
                            clean_lines[idx + 1..]
                                .iter()
                                .map(|l| l.trim())
                                .find(|l| !l.is_empty())
                        };
                        if first_body.is_some_and(is_asm_data_directive_line) {
                            "variable"
                        } else {
                            "function"
                        }
                    };

                    let end_line = if let Some(&sz_line) = size_end_lines.get(head) {
                        sz_line.max(line_no)
                    } else {
                        let next_bound = top_boundary_lines
                            .iter()
                            .copied()
                            .find(|&b| b > idx)
                            .unwrap_or(clean_lines.len());
                        let mut end = line_no;
                        for j in (idx..next_bound).rev() {
                            if !raw_lines[j].trim().is_empty() {
                                end = j + 1;
                                break;
                            }
                        }
                        end
                    };

                    out.push(CachedSymbol {
                        name: head.to_string(),
                        kind,
                        start_line: line_no,
                        end_line,
                        signature: raw_sig,
                    });
                }
                continue;
            }
        }

        // 5. Keil ARMASM column-0 symbol forms: `Name PROC`, `Name EQU Expr`, `Name MACRO`, `Name RN r0`
        let tokens: Vec<&str> = t.split_whitespace().collect();
        if tokens.len() >= 2 && is_valid_ident(tokens[0]) && !is_asm_reserved_label_word(tokens[0]) {
            let name = tokens[0];
            let op = tokens[1].to_ascii_lowercase();
            match op.as_str() {
                "proc" => {
                    if seen.insert(name.to_string()) {
                        let mut end_line = line_no;
                        for j in (idx + 1)..clean_lines.len() {
                            if clean_lines[j]
                                .split_whitespace()
                                .any(|tok| tok.eq_ignore_ascii_case("endp"))
                            {
                                end_line = j + 1;
                                break;
                            }
                        }
                        out.push(CachedSymbol {
                            name: name.to_string(),
                            kind: "function",
                            start_line: line_no,
                            end_line,
                            signature: raw_sig,
                        });
                    }
                }
                "equ" | "seta" | "setl" | "sets" | "rn" | "=" => {
                    if seen.insert(name.to_string()) {
                        out.push(CachedSymbol {
                            name: name.to_string(),
                            kind: "macro",
                            start_line: line_no,
                            end_line: line_no,
                            signature: raw_sig,
                        });
                    }
                }
                "macro" => {
                    if seen.insert(name.to_string()) {
                        let mut end_line = line_no;
                        for j in (idx + 1)..clean_lines.len() {
                            if clean_lines[j]
                                .split_whitespace()
                                .any(|tok| tok.eq_ignore_ascii_case("mend"))
                            {
                                end_line = j + 1;
                                break;
                            }
                        }
                        out.push(CachedSymbol {
                            name: name.to_string(),
                            kind: "macro",
                            start_line: line_no,
                            end_line,
                            signature: raw_sig,
                        });
                    }
                }
                _ => {}
            }
        }
    }

    out
}

pub(crate) fn extract_asm_symbols_map(content: &str) -> HashMap<String, CachedSymbol> {
    let mut map = HashMap::new();
    for sym in extract_asm_symbols(content) {
        map.entry(sym.name.clone()).or_insert(sym);
    }
    map
}

#[derive(Debug, Clone)]
struct MemoryRegionInfo {
    origin: Option<i64>,
    length: Option<i64>,
    length_raw: Option<String>,
}

fn is_ld_non_symbol_lhs(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "origin"
            | "org"
            | "o"
            | "length"
            | "len"
            | "l"
            | "fill"
            | "memory"
            | "sections"
            | "entry"
            | "at"
            | "align"
            | "keep"
            | "provide"
            | "provide_hidden"
            | "assert"
            | "noload"
            | "define"
            | "symbol"
            | "region"
            | "block"
            | "place"
            | "size"
            | "alignment"
    )
}

/// Extract linker script symbols (`_estack`, `_sdata`, `PROVIDE(...)`, `MEMORY` regions, IAR ICF, Keil Scatter).
pub(crate) fn extract_linker_symbols(content: &str) -> Vec<CachedSymbol> {
    let raw_lines: Vec<&str> = content.lines().collect();
    let clean_lines = strip_comments_per_line(content, false);
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut in_memory = false;
    let mut memory_depth: i32 = 0;

    for (idx, line) in clean_lines.iter().enumerate() {
        let t = line.trim();
        let line_no = idx + 1;
        let raw_sig = raw_lines.get(idx).copied().unwrap_or("").trim().to_string();

        if t.is_empty() {
            continue;
        }

        // Track MEMORY { ... } block
        let upper = t.to_ascii_uppercase();
        if !in_memory && (upper == "MEMORY" || upper.starts_with("MEMORY ") || upper.starts_with("MEMORY{") || upper.starts_with("MEMORY\t")) {
            in_memory = true;
            memory_depth = 0;
        }
        if in_memory {
            let opens = t.bytes().filter(|&b| b == b'{').count() as i32;
            let closes = t.bytes().filter(|&b| b == b'}').count() as i32;
            let was_inside = memory_depth > 0;
            memory_depth += opens - closes;

            if was_inside || opens > 0 {
                // Parse `FLASH (rx) : ORIGIN = 0x08000000, LENGTH = 1024K`
                if let Some((lhs, rhs)) = t.split_once(':') {
                    let rhs_up = rhs.to_ascii_uppercase();
                    if rhs_up.contains("ORIGIN") || rhs_up.contains("ORG") || rhs_up.contains("LENGTH") || rhs_up.contains("LEN") {
                        let name = lhs
                            .trim()
                            .trim_start_matches('{')
                            .trim()
                            .split(|c: char| c.is_ascii_whitespace() || c == '(')
                            .next()
                            .unwrap_or("");
                        if is_valid_ident(name) && !is_ld_non_symbol_lhs(name) && seen.insert(name.to_string()) {
                            out.push(CachedSymbol {
                                name: name.to_string(),
                                kind: "region",
                                start_line: line_no,
                                end_line: line_no,
                                signature: raw_sig,
                            });
                        }
                    }
                }
            }
            if memory_depth <= 0 && (closes > 0 || (was_inside && memory_depth == 0)) {
                in_memory = false;
            }
            continue;
        }

        // 1. `PROVIDE(sym = expr)` / `PROVIDE_HIDDEN(sym = expr)`
        for kw in ["PROVIDE_HIDDEN", "PROVIDE"] {
            if let Some(pos) = t.find(kw) {
                let before_ok = pos == 0 || !is_ident_continue(t.as_bytes()[pos - 1]);
                let after = &t[pos + kw.len()..];
                if before_ok {
                    let trimmed_after = after.trim_start();
                    if let Some(inner) = trimmed_after.strip_prefix('(') {
                        if let Some((lhs, _)) = inner.split_once('=') {
                            let name = lhs.trim();
                            if is_valid_ident(name) && !is_ld_non_symbol_lhs(name) && seen.insert(name.to_string()) {
                                out.push(CachedSymbol {
                                    name: name.to_string(),
                                    kind: "variable",
                                    start_line: line_no,
                                    end_line: line_no,
                                    signature: raw_sig.clone(),
                                });
                            }
                        }
                    }
                }
            }
        }

        // 2. IAR ICF: `define [exported] symbol NAME = EXPR;` / `define region NAME = ...;` / `define block NAME ...`
        let lower = t.to_ascii_lowercase();
        if lower.starts_with("define ") || lower.starts_with("define\t") {
            let parts: Vec<&str> = t.split_whitespace().collect();
            let mut cursor = 1usize;
            if parts.get(cursor).is_some_and(|w| w.eq_ignore_ascii_case("exported")) {
                cursor += 1;
            }
            if let Some(&kind_kw) = parts.get(cursor) {
                let kind_l = kind_kw.to_ascii_lowercase();
                if matches!(kind_l.as_str(), "symbol" | "region" | "block") {
                    if let Some(&raw_name) = parts.get(cursor + 1) {
                        let name = raw_name.trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_');
                        if is_valid_ident(name) && seen.insert(name.to_string()) {
                            out.push(CachedSymbol {
                                name: name.to_string(),
                                kind: if kind_l == "symbol" { "variable" } else { "region" },
                                start_line: line_no,
                                end_line: line_no,
                                signature: raw_sig,
                            });
                            continue;
                        }
                    }
                }
            }
        }

        // 3. Keil Scatter load/execution region: `LR_IROM1 0x08000000 0x00100000 {`
        if t.ends_with('{') && !t.contains('=') && !t.contains(':') {
            let parts: Vec<&str> = t.trim_end_matches('{').split_whitespace().collect();
            if parts.len() >= 2
                && is_valid_ident(parts[0])
                && !is_ld_non_symbol_lhs(parts[0])
                && (parts[1].starts_with("0x") || parts[1].starts_with("0X") || parts[1].starts_with('+'))
            {
                let name = parts[0];
                if seen.insert(name.to_string()) {
                    out.push(CachedSymbol {
                        name: name.to_string(),
                        kind: "region",
                        start_line: line_no,
                        end_line: line_no,
                        signature: raw_sig,
                    });
                    continue;
                }
            }
        }

        // 4. Standard LD symbol assignment (`_estack = ORIGIN(RAM) + LENGTH(RAM);`, `_sdata = .;`)
        if let Some(eq_idx) = find_assignment_eq(t) {
            let lhs = t[..eq_idx].trim();
            if is_valid_ident(lhs) && !is_ld_non_symbol_lhs(lhs) && seen.insert(lhs.to_string()) {
                out.push(CachedSymbol {
                    name: lhs.to_string(),
                    kind: "variable",
                    start_line: line_no,
                    end_line: line_no,
                    signature: raw_sig,
                });
            }
        }
    }

    out
}

pub(crate) fn extract_linker_symbols_map(content: &str) -> HashMap<String, CachedSymbol> {
    let mut map = HashMap::new();
    for sym in extract_linker_symbols(content) {
        map.entry(sym.name.clone()).or_insert(sym);
    }
    map
}

fn find_assignment_eq(line: &str) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'=' {
            let prev = i.checked_sub(1).and_then(|p| bytes.get(p).copied());
            let next = bytes.get(i + 1).copied();
            if matches!(prev, Some(b'=' | b'!' | b'<' | b'>')) || next == Some(b'=') {
                i += 2;
                continue;
            }
            return Some(i);
        }
        i += 1;
    }
    None
}

/* ==================== Lightweight Integer Expression Evaluator for ASM/LD ==================== */

fn parse_size_or_int_literal(tok: &str) -> Option<i64> {
    let s = tok.trim().trim_start_matches('#').trim_start_matches('=');
    if s.is_empty() {
        return None;
    }
    let clean: String = s.chars().filter(|&c| c != '_').collect();
    let lower = clean.to_ascii_lowercase();
    let (body, mult): (&str, i64) = if let Some(b) = lower.strip_suffix('k') {
        if !lower.starts_with("0x") {
            (b, 1024)
        } else {
            (&lower, 1)
        }
    } else if let Some(b) = lower.strip_suffix('m') {
        if !lower.starts_with("0x") {
            (b, 1024 * 1024)
        } else {
            (&lower, 1)
        }
    } else if let Some(b) = lower.strip_suffix('g') {
        if !lower.starts_with("0x") {
            (b, 1024 * 1024 * 1024)
        } else {
            (&lower, 1)
        }
    } else {
        (&lower, 1)
    };
    let body = body.trim_end_matches(['u', 'l']);
    let val = if let Some(hex) = body.strip_prefix("0x") {
        i64::from_str_radix(hex, 16).ok()?
    } else if let Some(bin) = body.strip_prefix("0b") {
        i64::from_str_radix(bin, 2).ok()?
    } else if let Some(hex) = body.strip_suffix('h') {
        i64::from_str_radix(hex, 16).ok()?
    } else {
        body.parse::<i64>().ok()?
    };
    val.checked_mul(mult)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExprTok {
    Num(i64),
    Ident(String),
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Shl,
    Shr,
    Amp,
    Pipe,
    Caret,
    Tilde,
    LParen,
    RParen,
}

fn tokenize_int_expr(expr: &str) -> Option<Vec<ExprTok>> {
    let bytes = expr.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_')
            {
                i += 1;
            }
            let num = parse_size_or_int_literal(&expr[start..i])?;
            out.push(ExprTok::Num(num));
            continue;
        }
        if is_ident_start(b) {
            let start = i;
            while i < bytes.len() && is_ident_continue(bytes[i]) {
                i += 1;
            }
            out.push(ExprTok::Ident(expr[start..i].to_string()));
            continue;
        }
        match b {
            b'+' => { out.push(ExprTok::Plus); i += 1; }
            b'-' => { out.push(ExprTok::Minus); i += 1; }
            b'*' => { out.push(ExprTok::Star); i += 1; }
            b'/' => { out.push(ExprTok::Slash); i += 1; }
            b'%' => { out.push(ExprTok::Percent); i += 1; }
            b'&' => { out.push(ExprTok::Amp); i += 1; }
            b'|' => { out.push(ExprTok::Pipe); i += 1; }
            b'^' => { out.push(ExprTok::Caret); i += 1; }
            b'~' => { out.push(ExprTok::Tilde); i += 1; }
            b'(' => { out.push(ExprTok::LParen); i += 1; }
            b')' => { out.push(ExprTok::RParen); i += 1; }
            b'<' if i + 1 < bytes.len() && bytes[i + 1] == b'<' => {
                out.push(ExprTok::Shl);
                i += 2;
            }
            b'>' if i + 1 < bytes.len() && bytes[i + 1] == b'>' => {
                out.push(ExprTok::Shr);
                i += 2;
            }
            _ => return None,
        }
    }
    Some(out)
}

struct ExprParser<'a> {
    toks: &'a [ExprTok],
    pos: usize,
    regions: &'a HashMap<String, MemoryRegionInfo>,
    consts: &'a HashMap<String, i64>,
}

impl<'a> ExprParser<'a> {
    fn peek(&self) -> Option<&ExprTok> {
        self.toks.get(self.pos)
    }
    fn next(&mut self) -> Option<&ExprTok> {
        let t = self.toks.get(self.pos);
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    fn parse_bitor(&mut self) -> Option<i64> {
        let mut lhs = self.parse_bitxor()?;
        while matches!(self.peek(), Some(ExprTok::Pipe)) {
            self.next();
            lhs |= self.parse_bitxor()?;
        }
        Some(lhs)
    }

    fn parse_bitxor(&mut self) -> Option<i64> {
        let mut lhs = self.parse_bitand()?;
        while matches!(self.peek(), Some(ExprTok::Caret)) {
            self.next();
            lhs ^= self.parse_bitand()?;
        }
        Some(lhs)
    }

    fn parse_bitand(&mut self) -> Option<i64> {
        let mut lhs = self.parse_shift()?;
        while matches!(self.peek(), Some(ExprTok::Amp)) {
            self.next();
            lhs &= self.parse_shift()?;
        }
        Some(lhs)
    }

    fn parse_shift(&mut self) -> Option<i64> {
        let mut lhs = self.parse_add()?;
        loop {
            match self.peek() {
                Some(ExprTok::Shl) => {
                    self.next();
                    let rhs = self.parse_add()?;
                    lhs = lhs.wrapping_shl(rhs as u32);
                }
                Some(ExprTok::Shr) => {
                    self.next();
                    let rhs = self.parse_add()?;
                    lhs = lhs.wrapping_shr(rhs as u32);
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_add(&mut self) -> Option<i64> {
        let mut lhs = self.parse_mul()?;
        loop {
            match self.peek() {
                Some(ExprTok::Plus) => {
                    self.next();
                    lhs = lhs.checked_add(self.parse_mul()?)?;
                }
                Some(ExprTok::Minus) => {
                    self.next();
                    lhs = lhs.checked_sub(self.parse_mul()?)?;
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_mul(&mut self) -> Option<i64> {
        let mut lhs = self.parse_unary()?;
        loop {
            match self.peek() {
                Some(ExprTok::Star) => {
                    self.next();
                    lhs = lhs.checked_mul(self.parse_unary()?)?;
                }
                Some(ExprTok::Slash) => {
                    self.next();
                    let rhs = self.parse_unary()?;
                    if rhs == 0 {
                        return None;
                    }
                    lhs = lhs.checked_div(rhs)?;
                }
                Some(ExprTok::Percent) => {
                    self.next();
                    let rhs = self.parse_unary()?;
                    if rhs == 0 {
                        return None;
                    }
                    lhs = lhs.checked_rem(rhs)?;
                }
                _ => break,
            }
        }
        Some(lhs)
    }

    fn parse_unary(&mut self) -> Option<i64> {
        match self.peek() {
            Some(ExprTok::Plus) => {
                self.next();
                self.parse_unary()
            }
            Some(ExprTok::Minus) => {
                self.next();
                self.parse_unary()?.checked_neg()
            }
            Some(ExprTok::Tilde) => {
                self.next();
                Some(!self.parse_unary()?)
            }
            _ => self.parse_primary(),
        }
    }

    fn parse_primary(&mut self) -> Option<i64> {
        match self.next()?.clone() {
            ExprTok::Num(n) => Some(n),
            ExprTok::LParen => {
                let v = self.parse_bitor()?;
                if !matches!(self.next(), Some(ExprTok::RParen)) {
                    return None;
                }
                Some(v)
            }
            ExprTok::Ident(name) => {
                if matches!(self.peek(), Some(ExprTok::LParen)) {
                    self.next();
                    let arg = match self.next()? {
                        ExprTok::Ident(id) => id.clone(),
                        _ => return None,
                    };
                    if !matches!(self.next(), Some(ExprTok::RParen)) {
                        return None;
                    }
                    let region = self.regions.get(&arg)?;
                    if name.eq_ignore_ascii_case("ORIGIN") {
                        region.origin
                    } else if name.eq_ignore_ascii_case("LENGTH") {
                        region.length
                    } else {
                        None
                    }
                } else {
                    self.consts.get(&name).copied()
                }
            }
            _ => None,
        }
    }
}

fn eval_int_with_env(
    expr: &str,
    regions: &HashMap<String, MemoryRegionInfo>,
    consts: &HashMap<String, i64>,
) -> Option<i64> {
    let trimmed = expr.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return None;
    }
    let toks = tokenize_int_expr(trimmed)?;
    if toks.is_empty() {
        return None;
    }
    let mut parser = ExprParser {
        toks: &toks,
        pos: 0,
        regions,
        consts,
    };
    let val = parser.parse_bitor()?;
    if parser.pos == toks.len() {
        Some(val)
    } else {
        None
    }
}

#[derive(Debug, Clone)]
pub struct AsmLdEvalInfo {
    pub numeric_value: Option<i64>,
    pub numeric_raw: Option<String>,
    pub meta_right: Option<String>,
}

/// Evaluate numeric constants or `MEMORY` regions inside a Linker Script for Ctrl+Hover radices.
/// Uses a two-pass scan so forward references like `_estack = ORIGIN(RAM) + LENGTH(RAM);`
/// placed BEFORE `MEMORY { ... }` (standard STM32CubeMX layout) evaluate accurately.
pub fn eval_linker_symbol_info(content: &str, symbol_name: &str) -> Option<AsmLdEvalInfo> {
    let clean_lines = strip_comments_per_line(content, false);
    let mut regions: HashMap<String, MemoryRegionInfo> = HashMap::new();
    let mut consts: HashMap<String, i64> = HashMap::new();

    // Pass 1: Collect all MEMORY { ... } and Keil scatter regions first
    let mut in_memory = false;
    let mut memory_depth = 0i32;
    for line in &clean_lines {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let upper = t.to_ascii_uppercase();
        if !in_memory
            && (upper == "MEMORY"
                || upper.starts_with("MEMORY ")
                || upper.starts_with("MEMORY{")
                || upper.starts_with("MEMORY\t"))
        {
            in_memory = true;
            memory_depth = 0;
        }
        if in_memory {
            let opens = t.bytes().filter(|&b| b == b'{').count() as i32;
            let closes = t.bytes().filter(|&b| b == b'}').count() as i32;
            let was_inside = memory_depth > 0;
            memory_depth += opens - closes;

            if was_inside || opens > 0 {
                if let Some((lhs, rhs)) = t.split_once(':') {
                    let name = lhs
                        .trim()
                        .trim_start_matches('{')
                        .trim()
                        .split(|c: char| c.is_ascii_whitespace() || c == '(')
                        .next()
                        .unwrap_or("");
                    if is_valid_ident(name) {
                        let mut origin = None;
                        let mut length = None;
                        let mut length_raw = None;
                        for part in rhs.split(',') {
                            if let Some((k, v)) = part.split_once('=') {
                                let kl = k.trim().to_ascii_lowercase();
                                let vt = v.trim().trim_end_matches('}').trim();
                                if matches!(kl.as_str(), "origin" | "org" | "o") {
                                    origin = eval_int_with_env(vt, &regions, &consts);
                                } else if matches!(kl.as_str(), "length" | "len" | "l") {
                                    length = eval_int_with_env(vt, &regions, &consts);
                                    length_raw = Some(vt.to_string());
                                }
                            }
                        }
                        if origin.is_some() || length.is_some() {
                            regions.insert(
                                name.to_string(),
                                MemoryRegionInfo {
                                    origin,
                                    length,
                                    length_raw,
                                },
                            );
                        }
                    }
                }
            }
            if memory_depth <= 0 && (closes > 0 || (was_inside && memory_depth == 0)) {
                in_memory = false;
            }
            continue;
        }

        // Keil scatter region: `LR_IROM1 0x08000000 0x00100000 {`
        if t.ends_with('{') && !t.contains('=') && !t.contains(':') {
            let parts: Vec<&str> = t.trim_end_matches('{').split_whitespace().collect();
            if parts.len() >= 2 && is_valid_ident(parts[0]) {
                let origin = eval_int_with_env(parts[1], &regions, &consts);
                let length = parts.get(2).and_then(|p| eval_int_with_env(p, &regions, &consts));
                if origin.is_some() {
                    regions.insert(
                        parts[0].to_string(),
                        MemoryRegionInfo {
                            origin,
                            length,
                            length_raw: parts.get(2).map(|s| s.to_string()),
                        },
                    );
                }
            }
        }
    }

    // Pass 2: Evaluate symbol assignments using the populated MEMORY regions map
    in_memory = false;
    memory_depth = 0;
    for line in &clean_lines {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let upper = t.to_ascii_uppercase();
        if !in_memory
            && (upper == "MEMORY"
                || upper.starts_with("MEMORY ")
                || upper.starts_with("MEMORY{")
                || upper.starts_with("MEMORY\t"))
        {
            in_memory = true;
            memory_depth = 0;
        }
        if in_memory {
            let opens = t.bytes().filter(|&b| b == b'{').count() as i32;
            let closes = t.bytes().filter(|&b| b == b'}').count() as i32;
            let was_inside = memory_depth > 0;
            memory_depth += opens - closes;
            if memory_depth <= 0 && (closes > 0 || (was_inside && memory_depth == 0)) {
                in_memory = false;
            }
            continue;
        }

        let expr_pair: Option<(&str, &str)> = if let Some(rest) = t.strip_prefix("define ") {
            let rest = rest.trim_start();
            let rest = rest.strip_prefix("exported ").unwrap_or(rest).trim_start();
            rest.strip_prefix("symbol ")
                .and_then(|s| s.split_once('='))
                .map(|(l, r)| (l.trim(), r.trim().trim_end_matches(';').trim()))
        } else if let Some(inner) = t
            .strip_prefix("PROVIDE_HIDDEN")
            .or_else(|| t.strip_prefix("PROVIDE"))
            .map(str::trim_start)
            .and_then(|s| s.strip_prefix('('))
        {
            inner
                .trim_end_matches(';')
                .trim_end()
                .trim_end_matches(')')
                .split_once('=')
                .map(|(l, r)| (l.trim(), r.trim()))
        } else if let Some(eq) = find_assignment_eq(t) {
            Some((
                t[..eq].trim(),
                t[eq + 1..].trim().trim_end_matches(';').trim(),
            ))
        } else {
            None
        };

        if let Some((lhs, rhs)) = expr_pair {
            if is_valid_ident(lhs) && !is_ld_non_symbol_lhs(lhs) {
                let evaluated = eval_int_with_env(rhs, &regions, &consts);
                if let Some(v) = evaluated {
                    consts.insert(lhs.to_string(), v);
                }
                if lhs == symbol_name {
                    return Some(AsmLdEvalInfo {
                        numeric_value: evaluated,
                        numeric_raw: evaluated.map(|_| rhs.to_string()),
                        meta_right: Some("linker".to_string()),
                    });
                }
            }
        }
    }

    if let Some(reg) = regions.get(symbol_name) {
        let meta = match &reg.length_raw {
            Some(lr) => Some(format!("MEMORY · {lr}")),
            None => Some("MEMORY".to_string()),
        };
        return Some(AsmLdEvalInfo {
            numeric_value: reg.origin,
            numeric_raw: reg.origin.map(|o| format!("0x{o:08X}")),
            meta_right: meta,
        });
    }
    None
}

/// Evaluate numeric constants (`.equ` / `.set` / `EQU` / `SETA`) inside an ASM file.
pub fn eval_asm_constant_info(content: &str, symbol_name: &str) -> Option<AsmLdEvalInfo> {
    let clean_lines = strip_comments_per_line(content, true);
    let empty_regions = HashMap::new();
    let mut consts: HashMap<String, i64> = HashMap::new();

    for line in &clean_lines {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        let pair: Option<(&str, &str)> = if lower.starts_with(".equ ")
            || lower.starts_with(".equ\t")
            || lower.starts_with(".set ")
            || lower.starts_with(".set\t")
            || lower.starts_with(".equiv ")
            || lower.starts_with(".equiv\t")
        {
            t.split_once(|c: char| c.is_ascii_whitespace())
                .and_then(|(_, rest)| rest.split_once(','))
                .map(|(l, r)| (l.trim(), r.trim()))
        } else {
            let mut parts = t.splitn(3, |c: char| c.is_ascii_whitespace());
            let p0 = parts.next().unwrap_or("");
            let p1 = parts.next().unwrap_or("");
            let p2 = parts.next().unwrap_or("").trim();
            if is_valid_ident(p0)
                && matches!(p1.to_ascii_lowercase().as_str(), "equ" | "seta" | "=")
                && !p2.is_empty()
            {
                Some((p0, p2))
            } else {
                None
            }
        };

        if let Some((lhs, rhs)) = pair {
            if is_valid_ident(lhs) {
                let val = eval_int_with_env(rhs, &empty_regions, &consts);
                if let Some(v) = val {
                    consts.insert(lhs.to_string(), v);
                }
                if lhs == symbol_name {
                    return Some(AsmLdEvalInfo {
                        numeric_value: val,
                        numeric_raw: Some(rhs.to_string()),
                        meta_right: Some("asm".to_string()),
                    });
                }
            }
        }
    }
    None
}

/// Supplement Tree-sitter C symbol indexing for Keil ARMCC v5 bare-brace `__asm` functions
/// (e.g. `__asm void PendSV_Handler(void) { MRS r0, psp ... BX lr }`).
pub(crate) fn extract_keil_asm_functions(content: &str) -> Vec<CachedSymbol> {
    if !content.contains("__asm") {
        return Vec::new();
    }
    let lines: Vec<&str> = content.lines().collect();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        let rest = if let Some(r) = trimmed.strip_prefix("__asm") {
            if r.as_bytes()
                .first()
                .is_some_and(|b| !is_ident_continue(*b))
            {
                r.trim_start()
            } else {
                i += 1;
                continue;
            }
        } else {
            i += 1;
            continue;
        };

        // Must NOT be `__asm(...)` or `__asm volatile(...)` or `__asm { ... }`
        if rest.starts_with('(')
            || rest.starts_with('{')
            || rest.starts_with("volatile")
            || rest.starts_with("__volatile__")
        {
            i += 1;
            continue;
        }

        // Look for `RetType FuncName(...) {`
        if let Some(open_paren) = rest.find('(') {
            let before_paren = rest[..open_paren].trim_end();
            let fn_name = before_paren
                .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap_or("");
            if is_valid_ident(fn_name)
                && !matches!(fn_name, "void" | "if" | "while" | "for" | "switch")
            {
                // Locate opening `{` on this or next line, then balance braces
                let mut open_found = false;
                let mut depth = 0i32;
                let mut end_line = i + 1;
                for j in i..lines.len().min(i + 400) {
                    for ch in lines[j].chars() {
                        if ch == '{' {
                            depth += 1;
                            open_found = true;
                        } else if ch == '}' {
                            depth -= 1;
                        }
                    }
                    if !open_found && lines[j].contains(';') {
                        break;
                    }
                    if open_found && depth == 0 {
                        end_line = j + 1;
                        break;
                    }
                }
                if open_found && depth == 0 {
                    out.push(CachedSymbol {
                        name: fn_name.to_string(),
                        kind: "function",
                        start_line: i + 1,
                        end_line,
                        signature: trimmed.trim_end_matches('{').trim().to_string(),
                    });
                    i = end_line;
                    continue;
                }
            }
        }
        i += 1;
    }

    out
}
