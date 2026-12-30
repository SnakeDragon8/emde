//! Byte-preserving C/C++ embedded qualifier preprocessor for Tree-sitter parsing.
//!
//! Real embedded MCU headers (ARM CMSIS, STM32 HAL, GD32, Keil MDK, IAR, GCC) heavily decorate
//! struct fields and declarations with qualifier macros such as `__IO`, `__I`, `__O`, `__IOM`,
//! `__IM`, `__OM`, `__packed`, `__WEAK`, `__STATIC_INLINE`, `__ALIGN_BEGIN`, `__ALIGN_END`.
//! Because Tree-sitter C/C++ parses without a C preprocessor, `__IO uint32_t MODER;` is otherwise
//! misparsed as `type = __IO`, `field_identifier = uint32_t`, `ERROR = MODER` — corrupting struct
//! layouts, syntax highlighting, symbol indexing, and reference tracking simultaneously.
//!
//! Replacing only those qualifier tokens (strictly outside comments, strings, preprocessor
//! directives, and member accesses) with equal-length ASCII spaces keeps EVERY byte offset,
//! UTF-8 boundary, line number, and column index 100% identical to the original source while
//! letting Tree-sitter produce a clean, error-free AST.

use crate::SupportedLang;
use std::borrow::Cow;
use std::ops::Range;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaskedQualifierKind {
    /// CMSIS / HAL uppercase macro qualifier (e.g. `__IO`, `__I`, `__O`, `__WEAK`, `__STATIC_INLINE`)
    /// Highlighted as `preproc` with `role: Some("symbol")` so Ctrl+Hover/Click still jumps to `#define`.
    MacroQualifier,
    /// Compiler-extension qualifier keyword (e.g. `__packed`, `__weak`, `__inline`, `__irq`)
    /// Highlighted as `keyword` with `role: None`.
    CompilerKeyword,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MaskedQualifier {
    pub start_byte: usize,
    pub end_byte: usize,
    pub kind: MaskedQualifierKind,
    pub is_packed: bool,
}

pub struct PreparedCSource<'a> {
    text: Cow<'a, str>,
    masked: Vec<MaskedQualifier>,
}

impl<'a> PreparedCSource<'a> {
    #[inline]
    pub fn parse_str(&self) -> &str {
        self.text.as_ref()
    }

    #[inline]
    pub fn masked(&self) -> &[MaskedQualifier] {
        &self.masked
    }

    #[inline]
    pub fn contains_exact(&self, start_byte: usize, end_byte: usize) -> bool {
        self.masked
            .binary_search_by_key(&start_byte, |m| m.start_byte)
            .ok()
            .is_some_and(|idx| self.masked[idx].end_byte == end_byte)
    }

    /// Returns true if a packed qualifier (`__packed` / `__PACKED` / `__packed__`) was masked
    /// inside `[outer_start, outer_end)` outside `exclude` (typically the struct body range).
    #[inline]
    pub fn has_packed_in_range(
        &self,
        outer_start: usize,
        outer_end: usize,
        exclude: Range<usize>,
    ) -> bool {
        self.masked.iter().any(|m| {
            m.is_packed
                && m.start_byte >= outer_start
                && m.end_byte <= outer_end
                && !(m.start_byte >= exclude.start && m.end_byte <= exclude.end)
        })
    }
}

#[inline]
fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

#[inline]
fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

struct QualifierSpec {
    kind: MaskedQualifierKind,
    is_packed: bool,
    allow_postfix: bool,
}

fn classify_embedded_qualifier(tok: &str) -> Option<QualifierSpec> {
    match tok {
        // ARM CMSIS register access qualifiers (present in nearly every MCU device header)
        "__IO" | "__I" | "__O" | "__IOM" | "__IM" | "__OM" => Some(QualifierSpec {
            kind: MaskedQualifierKind::MacroQualifier,
            is_packed: false,
            allow_postfix: false,
        }),
        // Packing macros / keywords
        "__PACKED" => Some(QualifierSpec {
            kind: MaskedQualifierKind::MacroQualifier,
            is_packed: true,
            allow_postfix: true,
        }),
        "__packed" | "__packed__" => Some(QualifierSpec {
            kind: MaskedQualifierKind::CompilerKeyword,
            is_packed: true,
            allow_postfix: true,
        }),
        // Postfix-capable alignment / attribute macros
        "__ALIGN_END" | "__USED" | "__UNUSED" => Some(QualifierSpec {
            kind: MaskedQualifierKind::MacroQualifier,
            is_packed: false,
            allow_postfix: true,
        }),
        // Prefix CMSIS / HAL / linker-section macro qualifiers
        "__WEAK"
        | "__INLINE"
        | "__FORCEINLINE"
        | "__STATIC_INLINE"
        | "__STATIC_FORCEINLINE"
        | "__NO_RETURN"
        | "__NORETURN"
        | "__RAM_FUNC"
        | "__ROOT"
        | "__NO_INIT"
        | "__ALIGN_BEGIN"
        | "__CCMRAM"
        | "__DTCMRAM"
        | "__ITCMRAM"
        | "__FAST_CODE" => Some(QualifierSpec {
            kind: MaskedQualifierKind::MacroQualifier,
            is_packed: false,
            allow_postfix: false,
        }),
        // Compiler-extension qualifier keywords not natively recognized by tree-sitter-c
        "__weak"
        | "__inline"
        | "__inline__"
        | "__forceinline"
        | "__noreturn"
        | "__ramfunc"
        | "__root"
        | "__no_init"
        | "__irq"
        | "__IRQ"
        | "__fiq"
        | "__interrupt"
        | "__task"
        | "__pure"
        | "__value_in_regs"
        | "__near"
        | "__far"
        | "__huge"
        | "__xdata"
        | "__idata"
        | "__data"
        | "__bdata"
        | "__pdata"
        | "__code"
        | "__sfr"
        | "__sbit"
        | "__bit"
        | "__reentrant" => Some(QualifierSpec {
            kind: MaskedQualifierKind::CompilerKeyword,
            is_packed: false,
            allow_postfix: false,
        }),
        _ => None,
    }
}

/// Peek the next non-whitespace, non-comment byte starting at `pos`.
fn peek_next_sig_byte(bytes: &[u8], mut pos: usize) -> Option<u8> {
    let n = bytes.len();
    while pos < n {
        let b = bytes[pos];
        if b.is_ascii_whitespace() {
            pos += 1;
            continue;
        }
        if b == b'/' && pos + 1 < n {
            if bytes[pos + 1] == b'/' {
                pos += 2;
                while pos < n && bytes[pos] != b'\n' {
                    pos += 1;
                }
                continue;
            }
            if bytes[pos + 1] == b'*' {
                pos += 2;
                while pos + 1 < n && !(bytes[pos] == b'*' && bytes[pos + 1] == b'/') {
                    pos += 1;
                }
                pos = (pos + 2).min(n);
                continue;
            }
        }
        return Some(b);
    }
    None
}

/// Prepare a byte-identical parsing view of `code` for Tree-sitter C/C++.
/// Zero-allocation fast path whenever `lang` is not C/C++ or no embedded qualifiers appear.
pub fn prepare_c_parse_source<'a>(lang: SupportedLang, code: &'a str) -> PreparedCSource<'a> {
    if !matches!(lang, SupportedLang::C | SupportedLang::Cpp) || !code.contains("__") {
        return PreparedCSource {
            text: Cow::Borrowed(code),
            masked: Vec::new(),
        };
    }

    let bytes = code.as_bytes();
    let n = bytes.len();
    let mut masked: Vec<MaskedQualifier> = Vec::new();
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut prev_sig_byte: Option<u8> = None;
    let mut prev_was_arrow = false;

    while i < n {
        let b = bytes[i];

        // Newline resets line-start state
        if b == b'\n' {
            at_line_start = true;
            i += 1;
            continue;
        }
        if b == b' ' || b == b'\t' || b == b'\r' || b == 0x0c {
            i += 1;
            continue;
        }

        // Preprocessor directive line (respecting backslash line continuations): never mask!
        if at_line_start && b == b'#' {
            at_line_start = false;
            i += 1;
            while i < n {
                if bytes[i] == b'\\' {
                    if i + 1 < n && bytes[i + 1] == b'\n' {
                        i += 2;
                        continue;
                    }
                    if i + 2 < n && bytes[i + 1] == b'\r' && bytes[i + 2] == b'\n' {
                        i += 3;
                        continue;
                    }
                }
                if bytes[i] == b'\n' {
                    break;
                }
                i += 1;
            }
            prev_sig_byte = Some(b'\n');
            prev_was_arrow = false;
            continue;
        }

        // Line comment
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Block comment
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(n);
            continue;
        }

        at_line_start = false;

        // String / char literal
        if b == b'"' || b == b'\'' {
            let quote = b;
            i += 1;
            while i < n {
                if bytes[i] == b'\\' && i + 1 < n {
                    i += 2;
                    continue;
                }
                if bytes[i] == quote {
                    i += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    break;
                }
                i += 1;
            }
            prev_sig_byte = Some(quote);
            prev_was_arrow = false;
            continue;
        }

        // Member arrow `->`
        if b == b'-' && i + 1 < n && bytes[i + 1] == b'>' {
            prev_sig_byte = Some(b'>');
            prev_was_arrow = true;
            i += 2;
            continue;
        }

        // Identifier token
        if is_ident_start(b) {
            let start = i;
            i += 1;
            while i < n && is_ident_continue(bytes[i]) {
                i += 1;
            }
            let tok = &code[start..i];
            let after_member_op = prev_sig_byte == Some(b'.') || prev_was_arrow;

            if !after_member_op && tok.starts_with("__") {
                if let Some(spec) = classify_embedded_qualifier(tok) {
                    if let Some(next_b) = peek_next_sig_byte(bytes, i) {
                        let valid_prefix = is_ident_start(next_b);
                        let valid_postfix = spec.allow_postfix
                            && matches!(next_b, b';' | b',' | b'=' | b'{' | b'}' | b')')
                            && prev_sig_byte.is_some_and(|p| {
                                is_ident_continue(p) || matches!(p, b'}' | b']' | b')' | b'*')
                            });
                        if valid_prefix || valid_postfix {
                            masked.push(MaskedQualifier {
                                start_byte: start,
                                end_byte: i,
                                kind: spec.kind,
                                is_packed: spec.is_packed,
                            });
                            // Preserve previous significant byte so chained qualifiers stay transparent
                            continue;
                        }
                    }
                }
            }

            prev_sig_byte = Some(bytes[i - 1]);
            prev_was_arrow = false;
            continue;
        }

        prev_sig_byte = Some(b);
        prev_was_arrow = false;
        i += 1;
    }

    if masked.is_empty() {
        return PreparedCSource {
            text: Cow::Borrowed(code),
            masked,
        };
    }

    let mut owned = code.as_bytes().to_vec();
    for m in &masked {
        owned[m.start_byte..m.end_byte].fill(b' ');
    }
    // SAFETY: `code` is valid UTF-8 and every masked slice is a pure-ASCII identifier replaced with ASCII spaces.
    let owned_str = String::from_utf8(owned).expect("ASCII masking preserves UTF-8");
    PreparedCSource {
        text: Cow::Owned(owned_str),
        masked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_cmsis_register_qualifiers_preserving_exact_byte_offsets() {
        let code = r#"#define __IO volatile
/* __IO comment */
const char *s = "__IO";
typedef struct {
  __IO uint32_t MODER;
  __I  uint16_t IDR;
  __O  uint8_t  BSRR;
  __IOM uint32_t AFR[2];
} GPIO_TypeDef;
"#;
        let prep = prepare_c_parse_source(SupportedLang::C, code);
        assert_eq!(prep.parse_str().len(), code.len());
        // `#define __IO`, comment, and string literal must remain intact
        assert!(prep.parse_str().contains("#define __IO volatile"));
        assert!(prep.parse_str().contains("/* __IO comment */"));
        assert!(prep.parse_str().contains("\"__IO\""));
        // All 4 struct field qualifiers must be masked to spaces
        assert_eq!(prep.masked().len(), 4);
        assert!(prep.parse_str().contains("     uint32_t MODER;"));
        assert!(prep.parse_str().contains("     uint16_t IDR;"));
        assert!(prep.parse_str().contains("     uint8_t  BSRR;"));
        assert!(prep.parse_str().contains("      uint32_t AFR[2];"));
    }

    #[test]
    fn preserves_member_access_and_value_expressions() {
        let code = "int x = obj.__IO + ptr->__I;\nint y = __IO;\n";
        let prep = prepare_c_parse_source(SupportedLang::C, code);
        assert!(prep.masked().is_empty());
        assert_eq!(prep.parse_str(), code);
    }
}
