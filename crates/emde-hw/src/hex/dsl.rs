//! Extended `# fields:` protocol DSL parser and bounded byte-stream evaluator.
//!
//! Supported syntax:
//! - Scalars: `u8/i8/u16/i16/u32/i32/u64/i64/f32/f64` (optional `le`/`be` suffix)
//! - Q fixed-point: `q7/q12/q15/q16/q24/q31` or `<u|i><8|16|32>q<frac>[le|be]`
//! - Byte/text slices: `bytes/hex/ascii/utf8`
//! - Fixed, dynamic & remainder arrays: `u8 payload[len];`, `u8 data[len - 2];`, `u8 body[..-2];`
//! - Bitfield splits: `u8 flags { 0..3 mode; 4..6 prio; 7 err; }` (also `3:0 mode;`)
//! - Conditionals: `if cmd == 0x01 { ... } else if cmd == 0x02 { ... } else { ... }`
//! - Repeated frames & TLV: `repeat { ... }`, `repeat(N) { ... }`, `repeat until eof { ... }`,
//!   `tlv(u8, u8) { 0x01: u16le voltage; 0x02: ascii label[..]; }`

use crate::hex::convert::{decode_q_fixed, format_float_clean};
use crate::hex::unpack::{HexFieldKind, HexFieldNode};
use crate::Endianness;
use std::collections::HashMap;

const MAX_DSL_NODES: usize = 4096;
const MAX_DSL_DEPTH: usize = 16;
const MAX_LOOP_ITERS: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Ident(String),
    Int(i64),
    Semi,
    Colon,
    Comma,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    LParen,
    RParen,
    DotDot,
    EqEq,
    Neq,
    Lt,
    Le,
    Gt,
    Ge,
    AndAnd,
    OrOr,
    Amp,
    Pipe,
    Caret,
    Shl,
    Shr,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Bang,
    Tilde,
}

fn tokenize(src: &str) -> Result<Vec<Tok>, String> {
    let mut out = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Comments `// ...` or `# ...` inside DSL
        if (b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/') || b == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }

        // Two-char operators
        if i + 1 < bytes.len() {
            let pair = (b, bytes[i + 1]);
            let two = match pair {
                (b'.', b'.') => Some(Tok::DotDot),
                (b'=', b'=') => Some(Tok::EqEq),
                (b'!', b'=') => Some(Tok::Neq),
                (b'<', b'=') => Some(Tok::Le),
                (b'>', b'=') => Some(Tok::Ge),
                (b'<', b'<') => Some(Tok::Shl),
                (b'>', b'>') => Some(Tok::Shr),
                (b'&', b'&') => Some(Tok::AndAnd),
                (b'|', b'|') => Some(Tok::OrOr),
                _ => None,
            };
            if let Some(tok) = two {
                out.push(tok);
                i += 2;
                continue;
            }
        }

        let single = match b {
            b';' => Some(Tok::Semi),
            b':' => Some(Tok::Colon),
            b',' => Some(Tok::Comma),
            b'{' => Some(Tok::LBrace),
            b'}' => Some(Tok::RBrace),
            b'[' => Some(Tok::LBracket),
            b']' => Some(Tok::RBracket),
            b'(' => Some(Tok::LParen),
            b')' => Some(Tok::RParen),
            b'<' => Some(Tok::Lt),
            b'>' => Some(Tok::Gt),
            b'&' => Some(Tok::Amp),
            b'|' => Some(Tok::Pipe),
            b'^' => Some(Tok::Caret),
            b'+' => Some(Tok::Plus),
            b'-' => Some(Tok::Minus),
            b'*' => Some(Tok::Star),
            b'/' => Some(Tok::Slash),
            b'%' => Some(Tok::Percent),
            b'!' => Some(Tok::Bang),
            b'~' => Some(Tok::Tilde),
            _ => None,
        };
        if let Some(tok) = single {
            out.push(tok);
            i += 1;
            continue;
        }

        if b.is_ascii_digit() {
            let start = i;
            if b == b'0' && i + 1 < bytes.len() && matches!(bytes[i + 1], b'x' | b'X' | b'b' | b'B')
            {
                i += 2;
                while i < bytes.len() && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
                    i += 1;
                }
            } else {
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                    i += 1;
                }
            }
            let raw = src[start..i].replace('_', "");
            let val = if let Some(h) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
                i64::from_str_radix(h, 16)
            } else if let Some(bin) = raw.strip_prefix("0b").or_else(|| raw.strip_prefix("0B")) {
                i64::from_str_radix(bin, 2)
            } else {
                raw.parse::<i64>()
            }
            .map_err(|_| format!("无效整数字面量：{raw}"))?;
            out.push(Tok::Int(val));
            continue;
        }

        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            out.push(Tok::Ident(src[start..i].to_string()));
            continue;
        }

        return Err(format!("fields 语法中出现非法字符：'{}'", b as char));
    }

    Ok(out)
}

#[derive(Debug, Clone)]
enum Expr {
    Int(i64),
    Var(String),
    Unary {
        op: UnaryOp,
        rhs: Box<Expr>,
    },
    Binary {
        op: BinOp,
        lhs: Box<Expr>,
        rhs: Box<Expr>,
    },
}

#[derive(Debug, Clone, Copy)]
enum UnaryOp {
    Neg,
    BitNot,
    LogNot,
}

#[derive(Debug, Clone, Copy)]
enum BinOp {
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    Shl,
    Shr,
    BitAnd,
    BitXor,
    BitOr,
    Eq,
    Neq,
    Lt,
    Le,
    Gt,
    Ge,
    LogAnd,
    LogOr,
}

#[derive(Debug, Clone, Copy)]
enum ScalarType {
    U8,
    I8,
    U16(Option<Endianness>),
    I16(Option<Endianness>),
    U32(Option<Endianness>),
    I32(Option<Endianness>),
    U64(Option<Endianness>),
    I64(Option<Endianness>),
    F32(Option<Endianness>),
    F64(Option<Endianness>),
    QFixed {
        bytes: usize,
        signed: bool,
        frac_bits: u8,
        endian: Option<Endianness>,
    },
    Bytes,
    Ascii,
    Utf8,
}

impl ScalarType {
    fn unit_size(self) -> usize {
        match self {
            Self::U8 | Self::I8 | Self::Bytes | Self::Ascii | Self::Utf8 => 1,
            Self::U16(_) | Self::I16(_) => 2,
            Self::U32(_) | Self::I32(_) | Self::F32(_) => 4,
            Self::U64(_) | Self::I64(_) | Self::F64(_) => 8,
            Self::QFixed { bytes, .. } => bytes,
        }
    }
}

#[derive(Debug, Clone)]
enum ArrayLenSpec {
    Expr(Expr),
    Remaining { minus: Option<Expr> },
}

#[derive(Debug, Clone)]
struct BitfieldItem {
    lsb: usize,
    msb: usize,
    name: String,
}

#[derive(Debug, Clone)]
struct TlvCase {
    tag_value: i64,
    stmts: Vec<Stmt>,
}

#[derive(Debug, Clone)]
enum Stmt {
    Field {
        type_raw: String,
        scalar: ScalarType,
        name: String,
        array: Option<ArrayLenSpec>,
        bitfields: Vec<BitfieldItem>,
    },
    If {
        branches: Vec<(Expr, Vec<Stmt>)>,
        else_branch: Vec<Stmt>,
    },
    Repeat {
        count: Option<Expr>,
        body: Vec<Stmt>,
    },
    Tlv {
        tag_type: ScalarType,
        tag_raw: String,
        len_type: ScalarType,
        len_raw: String,
        cases: Vec<TlvCase>,
    },
}

fn parse_scalar_type(raw: &str) -> Option<ScalarType> {
    let lower = raw.to_ascii_lowercase();
    let (base, endian) = if let Some(b) = lower.strip_suffix("le") {
        (b, Some(Endianness::Little))
    } else if let Some(b) = lower.strip_suffix("be") {
        (b, Some(Endianness::Big))
    } else {
        (lower.as_str(), None)
    };

    match base {
        "u8" | "uint8" | "uint8_t" | "byte" => return Some(ScalarType::U8),
        "i8" | "int8" | "int8_t" => return Some(ScalarType::I8),
        "u16" | "uint16" | "uint16_t" => return Some(ScalarType::U16(endian)),
        "i16" | "int16" | "int16_t" => return Some(ScalarType::I16(endian)),
        "u32" | "uint32" | "uint32_t" => return Some(ScalarType::U32(endian)),
        "i32" | "int32" | "int32_t" => return Some(ScalarType::I32(endian)),
        "u64" | "uint64" | "uint64_t" => return Some(ScalarType::U64(endian)),
        "i64" | "int64" | "int64_t" => return Some(ScalarType::I64(endian)),
        "f32" | "float" => return Some(ScalarType::F32(endian)),
        "f64" | "double" => return Some(ScalarType::F64(endian)),
        "bytes" | "hex" | "raw" => return Some(ScalarType::Bytes),
        "ascii" | "str" | "char" => return Some(ScalarType::Ascii),
        "utf8" => return Some(ScalarType::Utf8),
        "q7" => {
            return Some(ScalarType::QFixed {
                bytes: 1,
                signed: true,
                frac_bits: 7,
                endian,
            });
        }
        "q12" => {
            return Some(ScalarType::QFixed {
                bytes: 2,
                signed: true,
                frac_bits: 12,
                endian,
            });
        }
        "q15" => {
            return Some(ScalarType::QFixed {
                bytes: 2,
                signed: true,
                frac_bits: 15,
                endian,
            });
        }
        "q16" => {
            return Some(ScalarType::QFixed {
                bytes: 4,
                signed: true,
                frac_bits: 16,
                endian,
            });
        }
        "q24" => {
            return Some(ScalarType::QFixed {
                bytes: 4,
                signed: true,
                frac_bits: 24,
                endian,
            });
        }
        "q31" => {
            return Some(ScalarType::QFixed {
                bytes: 4,
                signed: true,
                frac_bits: 31,
                endian,
            });
        }
        _ => {}
    }

    // Explicit fixed-point syntax: `i16q12`, `u16q8`, `i32q16`, `i8q7`
    if let Some((prefix, frac_str)) = base.split_once('q') {
        let frac_bits = frac_str.parse::<u8>().ok()?;
        let (signed, bytes) = match prefix {
            "i8" => (true, 1),
            "u8" => (false, 1),
            "i16" => (true, 2),
            "u16" => (false, 2),
            "i32" => (true, 4),
            "u32" => (false, 4),
            _ => return None,
        };
        if usize::from(frac_bits) <= bytes * 8 {
            return Some(ScalarType::QFixed {
                bytes,
                signed,
                frac_bits,
                endian,
            });
        }
    }

    None
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn next(&mut self) -> Option<Tok> {
        if self.pos < self.toks.len() {
            let t = self.toks[self.pos].clone();
            self.pos += 1;
            Some(t)
        } else {
            None
        }
    }

    fn expect(&mut self, expected: &Tok) -> Result<(), String> {
        match self.next() {
            Some(ref t) if t == expected => Ok(()),
            other => Err(format!("期望 {expected:?}，实际得到 {other:?}")),
        }
    }

    fn consume_if(&mut self, expected: &Tok) -> bool {
        if self.peek() == Some(expected) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn parse_program(&mut self) -> Result<Vec<Stmt>, String> {
        let mut stmts = Vec::new();
        while self.peek().is_some() {
            if self.consume_if(&Tok::Semi) {
                continue;
            }
            stmts.push(self.parse_stmt(0)?);
        }
        Ok(stmts)
    }

    fn parse_block(&mut self, depth: usize) -> Result<Vec<Stmt>, String> {
        if depth > MAX_DSL_DEPTH {
            return Err("fields 嵌套层级超过最大安全限制".to_string());
        }
        self.expect(&Tok::LBrace)?;
        let mut stmts = Vec::new();
        while let Some(tok) = self.peek() {
            if *tok == Tok::RBrace {
                self.next();
                return Ok(stmts);
            }
            if *tok == Tok::Semi {
                self.next();
                continue;
            }
            stmts.push(self.parse_stmt(depth + 1)?);
        }
        Err("缺少闭合大括号 '}'".to_string())
    }

    fn parse_stmt(&mut self, depth: usize) -> Result<Stmt, String> {
        let Some(Tok::Ident(kw)) = self.peek().cloned() else {
            return Err(format!("语句起始非法：{:?}", self.peek()));
        };
        match kw.as_str() {
            "if" => self.parse_if(depth),
            "repeat" => self.parse_repeat(depth),
            "tlv" => self.parse_tlv(depth),
            _ => self.parse_field(),
        }
    }

    fn parse_if(&mut self, depth: usize) -> Result<Stmt, String> {
        self.next(); // consume `if`
        let cond = self.parse_expr()?;
        let body = self.parse_block(depth)?;
        let mut branches = vec![(cond, body)];
        let mut else_branch = Vec::new();

        while matches!(self.peek(), Some(Tok::Ident(s)) if s == "else") {
            self.next(); // consume `else`
            if matches!(self.peek(), Some(Tok::Ident(s)) if s == "if") {
                self.next(); // consume `if`
                let c = self.parse_expr()?;
                let b = self.parse_block(depth)?;
                branches.push((c, b));
            } else {
                else_branch = self.parse_block(depth)?;
                break;
            }
        }
        Ok(Stmt::If {
            branches,
            else_branch,
        })
    }

    fn parse_repeat(&mut self, depth: usize) -> Result<Stmt, String> {
        self.next(); // consume `repeat`
        let mut count = None;
        if self.consume_if(&Tok::LParen) {
            let expr = self.parse_expr()?;
            self.expect(&Tok::RParen)?;
            count = Some(expr);
        } else if matches!(self.peek(), Some(Tok::Ident(s)) if s.eq_ignore_ascii_case("until")) {
            self.next(); // `until`
            if matches!(self.peek(), Some(Tok::Ident(s)) if s.eq_ignore_ascii_case("eof")) {
                self.next(); // `eof`
            }
        }
        let body = self.parse_block(depth)?;
        Ok(Stmt::Repeat { count, body })
    }

    fn parse_tlv(&mut self, depth: usize) -> Result<Stmt, String> {
        self.next(); // consume `tlv`
        self.expect(&Tok::LParen)?;
        let Some(Tok::Ident(tag_raw)) = self.next() else {
            return Err("tlv 需要 tag 类型（如 u8）".to_string());
        };
        let tag_type =
            parse_scalar_type(&tag_raw).ok_or_else(|| format!("tlv 无效 tag 类型：{tag_raw}"))?;
        self.expect(&Tok::Comma)?;
        let Some(Tok::Ident(len_raw)) = self.next() else {
            return Err("tlv 需要 length 类型（如 u8 / u16le）".to_string());
        };
        let len_type =
            parse_scalar_type(&len_raw).ok_or_else(|| format!("tlv 无效 length 类型：{len_raw}"))?;
        self.expect(&Tok::RParen)?;

        let mut cases = Vec::new();
        if self.consume_if(&Tok::LBrace) {
            while let Some(tok) = self.peek() {
                if *tok == Tok::RBrace {
                    self.next();
                    break;
                }
                if *tok == Tok::Semi {
                    self.next();
                    continue;
                }
                let Some(Tok::Int(tag_val)) = self.next() else {
                    return Err(format!("tlv 分支期望整数 tag，得到 {:?}", self.peek()));
                };
                self.expect(&Tok::Colon)?;
                let stmts = if self.peek() == Some(&Tok::LBrace) {
                    self.parse_block(depth + 1)?
                } else {
                    vec![self.parse_stmt(depth + 1)?]
                };
                cases.push(TlvCase {
                    tag_value: tag_val,
                    stmts,
                });
            }
        } else {
            self.consume_if(&Tok::Semi);
        }

        Ok(Stmt::Tlv {
            tag_type,
            tag_raw,
            len_type,
            len_raw,
            cases,
        })
    }

    fn parse_field(&mut self) -> Result<Stmt, String> {
        let Some(Tok::Ident(type_raw)) = self.next() else {
            return Err("字段缺少类型名".to_string());
        };
        let scalar =
            parse_scalar_type(&type_raw).ok_or_else(|| format!("未知字段类型：{type_raw}"))?;

        let Some(Tok::Ident(name)) = self.next() else {
            return Err(format!("类型 {type_raw} 后缺少字段名"));
        };

        let mut array = None;
        if self.consume_if(&Tok::LBracket) {
            if self.consume_if(&Tok::DotDot) {
                let minus = if self.consume_if(&Tok::Minus) {
                    Some(self.parse_expr()?)
                } else {
                    None
                };
                array = Some(ArrayLenSpec::Remaining { minus });
            } else {
                let expr = self.parse_expr()?;
                array = Some(ArrayLenSpec::Expr(expr));
            }
            self.expect(&Tok::RBracket)?;
        }

        let mut bitfields = Vec::new();
        if self.consume_if(&Tok::LBrace) {
            while let Some(tok) = self.peek() {
                if *tok == Tok::RBrace {
                    self.next();
                    break;
                }
                if *tok == Tok::Semi {
                    self.next();
                    continue;
                }
                let Some(Tok::Int(a)) = self.next() else {
                    return Err("位域声明应以位序号开头（如 `0..3 mode;` 或 `7 err;`）".to_string());
                };
                let (lsb, msb) = if self.consume_if(&Tok::DotDot) || self.consume_if(&Tok::Colon) {
                    let Some(Tok::Int(b)) = self.next() else {
                        return Err("位域区间缺少结束位号".to_string());
                    };
                    let ua = usize::try_from(a).map_err(|_| "位号不能为负".to_string())?;
                    let ub = usize::try_from(b).map_err(|_| "位号不能为负".to_string())?;
                    if ua <= ub {
                        (ua, ub)
                    } else {
                        (ub, ua)
                    }
                } else {
                    let ua = usize::try_from(a).map_err(|_| "位号不能为负".to_string())?;
                    (ua, ua)
                };
                let Some(Tok::Ident(bf_name)) = self.next() else {
                    return Err("位域缺少名称".to_string());
                };
                self.consume_if(&Tok::Semi);
                bitfields.push(BitfieldItem {
                    lsb,
                    msb,
                    name: bf_name,
                });
            }
        }

        self.consume_if(&Tok::Semi);
        Ok(Stmt::Field {
            type_raw,
            scalar,
            name,
            array,
            bitfields,
        })
    }

    fn parse_expr(&mut self) -> Result<Expr, String> {
        self.parse_log_or()
    }

    fn parse_log_or(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_log_and()?;
        while self.consume_if(&Tok::OrOr) {
            let rhs = self.parse_log_and()?;
            lhs = Expr::Binary {
                op: BinOp::LogOr,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_log_and(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_bit_or()?;
        while self.consume_if(&Tok::AndAnd) {
            let rhs = self.parse_bit_or()?;
            lhs = Expr::Binary {
                op: BinOp::LogAnd,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_bit_or(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_bit_xor()?;
        while self.consume_if(&Tok::Pipe) {
            let rhs = self.parse_bit_xor()?;
            lhs = Expr::Binary {
                op: BinOp::BitOr,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_bit_xor(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_bit_and()?;
        while self.consume_if(&Tok::Caret) {
            let rhs = self.parse_bit_and()?;
            lhs = Expr::Binary {
                op: BinOp::BitXor,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_bit_and(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_equality()?;
        while self.consume_if(&Tok::Amp) {
            let rhs = self.parse_equality()?;
            lhs = Expr::Binary {
                op: BinOp::BitAnd,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_equality(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_relational()?;
        loop {
            let op = match self.peek() {
                Some(Tok::EqEq) => BinOp::Eq,
                Some(Tok::Neq) => BinOp::Neq,
                _ => break,
            };
            self.next();
            let rhs = self.parse_relational()?;
            lhs = Expr::Binary {
                op,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_relational(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_shift()?;
        loop {
            let op = match self.peek() {
                Some(Tok::Lt) => BinOp::Lt,
                Some(Tok::Le) => BinOp::Le,
                Some(Tok::Gt) => BinOp::Gt,
                Some(Tok::Ge) => BinOp::Ge,
                _ => break,
            };
            self.next();
            let rhs = self.parse_shift()?;
            lhs = Expr::Binary {
                op,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_shift(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_additive()?;
        loop {
            let op = match self.peek() {
                Some(Tok::Shl) => BinOp::Shl,
                Some(Tok::Shr) => BinOp::Shr,
                _ => break,
            };
            self.next();
            let rhs = self.parse_additive()?;
            lhs = Expr::Binary {
                op,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_additive(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_multiplicative()?;
        loop {
            let op = match self.peek() {
                Some(Tok::Plus) => BinOp::Add,
                Some(Tok::Minus) => BinOp::Sub,
                _ => break,
            };
            self.next();
            let rhs = self.parse_multiplicative()?;
            lhs = Expr::Binary {
                op,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_multiplicative(&mut self) -> Result<Expr, String> {
        let mut lhs = self.parse_unary()?;
        loop {
            let op = match self.peek() {
                Some(Tok::Star) => BinOp::Mul,
                Some(Tok::Slash) => BinOp::Div,
                Some(Tok::Percent) => BinOp::Rem,
                _ => break,
            };
            self.next();
            let rhs = self.parse_unary()?;
            lhs = Expr::Binary {
                op,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            };
        }
        Ok(lhs)
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        match self.peek() {
            Some(Tok::Minus) => {
                self.next();
                Ok(Expr::Unary {
                    op: UnaryOp::Neg,
                    rhs: Box::new(self.parse_unary()?),
                })
            }
            Some(Tok::Tilde) => {
                self.next();
                Ok(Expr::Unary {
                    op: UnaryOp::BitNot,
                    rhs: Box::new(self.parse_unary()?),
                })
            }
            Some(Tok::Bang) => {
                self.next();
                Ok(Expr::Unary {
                    op: UnaryOp::LogNot,
                    rhs: Box::new(self.parse_unary()?),
                })
            }
            _ => self.parse_atom(),
        }
    }

    fn parse_atom(&mut self) -> Result<Expr, String> {
        match self.next() {
            Some(Tok::Int(v)) => Ok(Expr::Int(v)),
            Some(Tok::Ident(s)) => Ok(Expr::Var(s)),
            Some(Tok::LParen) => {
                let inner = self.parse_expr()?;
                self.expect(&Tok::RParen)?;
                Ok(inner)
            }
            other => Err(format!("表达式语法错误：{other:?}")),
        }
    }
}

struct EvalCtx<'a> {
    bytes: &'a [u8],
    base_offset: usize,
    cursor: usize,
    default_endian: Endianness,
    vars: HashMap<String, i64>,
    node_count: usize,
    color_counter: usize,
    warnings: Vec<String>,
}

impl<'a> EvalCtx<'a> {
    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.cursor)
    }

    fn next_id(&mut self) -> String {
        self.node_count += 1;
        format!("df-{}", self.node_count)
    }

    fn next_color(&mut self) -> usize {
        let c = self.color_counter % 8;
        self.color_counter += 1;
        c
    }

    fn eval_expr(&self, expr: &Expr) -> Result<i64, String> {
        match expr {
            Expr::Int(v) => Ok(*v),
            Expr::Var(name) => match name.as_str() {
                "remaining" => Ok(self.remaining() as i64),
                "offset" => Ok((self.base_offset + self.cursor) as i64),
                "total" => Ok(self.bytes.len() as i64),
                _ => self
                    .vars
                    .get(name)
                    .copied()
                    .ok_or_else(|| format!("未定义的字段变量：{name}")),
            },
            Expr::Unary { op, rhs } => {
                let v = self.eval_expr(rhs)?;
                Ok(match op {
                    UnaryOp::Neg => v.wrapping_neg(),
                    UnaryOp::BitNot => !v,
                    UnaryOp::LogNot => i64::from(v == 0),
                })
            }
            Expr::Binary { op, lhs, rhs } => {
                let l = self.eval_expr(lhs)?;
                let r = self.eval_expr(rhs)?;
                Ok(match op {
                    BinOp::Add => l.wrapping_add(r),
                    BinOp::Sub => l.wrapping_sub(r),
                    BinOp::Mul => l.wrapping_mul(r),
                    BinOp::Div => {
                        if r == 0 {
                            return Err("字段表达式出现除以 0".to_string());
                        }
                        l.wrapping_div(r)
                    }
                    BinOp::Rem => {
                        if r == 0 {
                            return Err("字段表达式出现对 0 取余".to_string());
                        }
                        l.wrapping_rem(r)
                    }
                    BinOp::Shl => l.wrapping_shl((r as u32) & 63),
                    BinOp::Shr => l.wrapping_shr((r as u32) & 63),
                    BinOp::BitAnd => l & r,
                    BinOp::BitXor => l ^ r,
                    BinOp::BitOr => l | r,
                    BinOp::Eq => i64::from(l == r),
                    BinOp::Neq => i64::from(l != r),
                    BinOp::Lt => i64::from(l < r),
                    BinOp::Le => i64::from(l <= r),
                    BinOp::Gt => i64::from(l > r),
                    BinOp::Ge => i64::from(l >= r),
                    BinOp::LogAnd => i64::from(l != 0 && r != 0),
                    BinOp::LogOr => i64::from(l != 0 || r != 0),
                })
            }
        }
    }

    fn decode_scalar_value(
        &self,
        scalar: ScalarType,
        slice: &[u8],
    ) -> (HexFieldKind, String, Option<String>, Option<i64>, Option<u64>) {
        let read_u = |end: Option<Endianness>| -> u64 {
            let mut buf = [0u8; 8];
            let n = slice.len().min(8);
            match end.unwrap_or(self.default_endian) {
                Endianness::Little => {
                    buf[..n].copy_from_slice(&slice[..n]);
                    u64::from_le_bytes(buf)
                }
                Endianness::Big => {
                    buf[8 - n..].copy_from_slice(&slice[..n]);
                    u64::from_be_bytes(buf)
                }
            }
        };

        match scalar {
            ScalarType::U8 => {
                let v = slice[0];
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{v:02X}")),
                    Some(i64::from(v)),
                    Some(u64::from(v)),
                )
            }
            ScalarType::I8 => {
                let v = slice[0] as i8;
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{:02X}", slice[0])),
                    Some(i64::from(v)),
                    Some(u64::from(slice[0])),
                )
            }
            ScalarType::U16(e) => {
                let v = read_u(e) as u16;
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{v:04X}")),
                    Some(i64::from(v)),
                    Some(u64::from(v)),
                )
            }
            ScalarType::I16(e) => {
                let u = read_u(e) as u16;
                let v = u as i16;
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{u:04X}")),
                    Some(i64::from(v)),
                    Some(u64::from(u)),
                )
            }
            ScalarType::U32(e) => {
                let v = read_u(e) as u32;
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{v:08X}")),
                    Some(i64::from(v)),
                    Some(u64::from(v)),
                )
            }
            ScalarType::I32(e) => {
                let u = read_u(e) as u32;
                let v = u as i32;
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{u:08X}")),
                    Some(i64::from(v)),
                    Some(u64::from(u)),
                )
            }
            ScalarType::U64(e) => {
                let v = read_u(e);
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{v:016X}")),
                    i64::try_from(v).ok(),
                    Some(v),
                )
            }
            ScalarType::I64(e) => {
                let u = read_u(e);
                let v = u as i64;
                (
                    HexFieldKind::Scalar,
                    v.to_string(),
                    Some(format!("0x{u:016X}")),
                    Some(v),
                    Some(u),
                )
            }
            ScalarType::F32(e) => {
                let bits = read_u(e) as u32;
                let f = f32::from_bits(bits);
                (
                    HexFieldKind::Float,
                    format_float_clean(f64::from(f)),
                    Some(format!("0x{bits:08X}")),
                    None,
                    Some(u64::from(bits)),
                )
            }
            ScalarType::F64(e) => {
                let bits = read_u(e);
                let f = f64::from_bits(bits);
                (
                    HexFieldKind::Float,
                    format_float_clean(f),
                    Some(format!("0x{bits:016X}")),
                    None,
                    Some(bits),
                )
            }
            ScalarType::QFixed {
                bytes,
                signed,
                frac_bits,
                endian,
            } => {
                let u = read_u(endian);
                let raw_i = if signed {
                    let shift = 64 - bytes * 8;
                    ((u << shift) as i64) >> shift
                } else {
                    u as i64
                };
                let val = decode_q_fixed(raw_i, frac_bits);
                let hex_w = bytes * 2;
                (
                    HexFieldKind::FixedPoint,
                    format!("{} (raw {raw_i})", format_float_clean(val)),
                    Some(format!("0x{u:0hex_w$X}")),
                    Some(raw_i),
                    Some(u),
                )
            }
            ScalarType::Bytes | ScalarType::Ascii | ScalarType::Utf8 => {
                let v = slice[0];
                (
                    HexFieldKind::Bytes,
                    format!("0x{v:02X}"),
                    Some(format!("0x{v:02X}")),
                    Some(i64::from(v)),
                    Some(u64::from(v)),
                )
            }
        }
    }

    fn exec_stmts(&mut self, stmts: &[Stmt], depth: usize) -> Result<Vec<HexFieldNode>, String> {
        if depth > MAX_DSL_DEPTH {
            return Err("fields 求值嵌套层级超限".to_string());
        }
        let mut nodes = Vec::new();
        for stmt in stmts {
            if self.node_count >= MAX_DSL_NODES {
                self.warnings
                    .push(format!("字段树节点数达到安全上限（{MAX_DSL_NODES}），已截断后续展开"));
                break;
            }
            match stmt {
                Stmt::Field {
                    type_raw,
                    scalar,
                    name,
                    array,
                    bitfields,
                } => {
                    let node = self.exec_field(type_raw, *scalar, name, array.as_ref(), bitfields)?;
                    nodes.push(node);
                }
                Stmt::If {
                    branches,
                    else_branch,
                } => {
                    let mut matched = false;
                    for (cond, body) in branches {
                        if self.eval_expr(cond)? != 0 {
                            nodes.extend(self.exec_stmts(body, depth + 1)?);
                            matched = true;
                            break;
                        }
                    }
                    if !matched && !else_branch.is_empty() {
                        nodes.extend(self.exec_stmts(else_branch, depth + 1)?);
                    }
                }
                Stmt::Repeat { count, body } => {
                    let max_iters = match count {
                        Some(expr) => {
                            let c = self.eval_expr(expr)?;
                            if c < 0 {
                                self.warnings.push(format!("repeat 次数为负（{c}），已跳过"));
                                0
                            } else {
                                (c as usize).min(MAX_LOOP_ITERS)
                            }
                        }
                        None => MAX_LOOP_ITERS,
                    };
                    for idx in 0..max_iters {
                        if count.is_none() && self.remaining() == 0 {
                            break;
                        }
                        if self.node_count >= MAX_DSL_NODES {
                            break;
                        }
                        let before = self.cursor;
                        let item_color = self.next_color();
                        let children = self.exec_stmts(body, depth + 1)?;
                        let end = self.cursor;
                        if count.is_none() && end == before {
                            self.warnings.push("repeat 循环未推进字节游标，已安全中止".to_string());
                            break;
                        }
                        nodes.push(HexFieldNode {
                            id: self.next_id(),
                            name: format!("[{idx}]"),
                            type_label: format!("item ({} B)", end.saturating_sub(before)),
                            kind: HexFieldKind::Group,
                            byte_start: self.base_offset + before,
                            byte_end: self.base_offset + end,
                            bit_offset: None,
                            bit_width: None,
                            color_index: item_color,
                            display_value: format!("{} 字段", children.len()),
                            hex_value: None,
                            raw_int: None,
                            truncated: false,
                            children,
                        });
                    }
                }
                Stmt::Tlv {
                    tag_type,
                    tag_raw,
                    len_type,
                    len_raw,
                    cases,
                } => {
                    let mut tlv_idx = 0usize;
                    while self.remaining() > 0 && tlv_idx < MAX_LOOP_ITERS {
                        if self.node_count >= MAX_DSL_NODES {
                            break;
                        }
                        let item_start = self.cursor;
                        let tag_sz = tag_type.unit_size();
                        let len_sz = len_type.unit_size();
                        if self.remaining() < tag_sz + len_sz {
                            self.warnings.push(format!(
                                "TLV #{tlv_idx} 头部字节不足（offset {}）",
                                self.base_offset + item_start
                            ));
                            break;
                        }
                        let tag_slice = &self.bytes[self.cursor..self.cursor + tag_sz];
                        let (_, tag_disp, tag_hex, tag_int, _) =
                            self.decode_scalar_value(*tag_type, tag_slice);
                        let tag_start = self.cursor;
                        self.cursor += tag_sz;

                        let len_slice = &self.bytes[self.cursor..self.cursor + len_sz];
                        let (_, len_disp, len_hex, len_int, _) =
                            self.decode_scalar_value(*len_type, len_slice);
                        let len_start = self.cursor;
                        self.cursor += len_sz;

                        let payload_len = len_int.unwrap_or(0).max(0) as usize;
                        let val_start = self.cursor;
                        let avail = self.remaining().min(payload_len);
                        let truncated = avail < payload_len;
                        let val_slice = &self.bytes[val_start..val_start + avail];
                        self.cursor += avail;

                        let group_color = self.next_color();
                        let mut children = vec![
                            HexFieldNode {
                                id: self.next_id(),
                                name: "tag".to_string(),
                                type_label: tag_raw.clone(),
                                kind: HexFieldKind::Scalar,
                                byte_start: self.base_offset + tag_start,
                                byte_end: self.base_offset + tag_start + tag_sz,
                                bit_offset: None,
                                bit_width: None,
                                color_index: group_color,
                                display_value: tag_disp.clone(),
                                hex_value: tag_hex.clone(),
                                raw_int: tag_int,
                                truncated: false,
                                children: Vec::new(),
                            },
                            HexFieldNode {
                                id: self.next_id(),
                                name: "length".to_string(),
                                type_label: len_raw.clone(),
                                kind: HexFieldKind::Scalar,
                                byte_start: self.base_offset + len_start,
                                byte_end: self.base_offset + len_start + len_sz,
                                bit_offset: None,
                                bit_width: None,
                                color_index: group_color,
                                display_value: len_disp,
                                hex_value: len_hex,
                                raw_int: len_int,
                                truncated: false,
                                children: Vec::new(),
                            },
                        ];

                        if let Some(matched) =
                            tag_int.and_then(|tv| cases.iter().find(|c| c.tag_value == tv))
                        {
                            let mut sub_ctx = EvalCtx {
                                bytes: val_slice,
                                base_offset: self.base_offset + val_start,
                                cursor: 0,
                                default_endian: self.default_endian,
                                vars: self.vars.clone(),
                                node_count: self.node_count,
                                color_counter: group_color,
                                warnings: Vec::new(),
                            };
                            let sub_nodes = sub_ctx.exec_stmts(&matched.stmts, depth + 1)?;
                            self.node_count = sub_ctx.node_count;
                            self.warnings.extend(sub_ctx.warnings);
                            children.extend(sub_nodes);
                        } else {
                            let preview = val_slice
                                .iter()
                                .take(16)
                                .map(|b| format!("{b:02X}"))
                                .collect::<Vec<_>>()
                                .join(" ");
                            let suffix = if val_slice.len() > 16 { " …" } else { "" };
                            children.push(HexFieldNode {
                                id: self.next_id(),
                                name: "value".to_string(),
                                type_label: format!("bytes[{payload_len}]"),
                                kind: HexFieldKind::Bytes,
                                byte_start: self.base_offset + val_start,
                                byte_end: self.base_offset + val_start + avail,
                                bit_offset: None,
                                bit_width: None,
                                color_index: group_color,
                                display_value: format!("{avail} B · {preview}{suffix}"),
                                hex_value: None,
                                raw_int: None,
                                truncated,
                                children: Vec::new(),
                            });
                        }

                        nodes.push(HexFieldNode {
                            id: self.next_id(),
                            name: format!("TLV[{tlv_idx}] tag={}", tag_hex.as_deref().unwrap_or(&tag_disp)),
                            type_label: format!("tlv ({} B)", self.cursor - item_start),
                            kind: HexFieldKind::Group,
                            byte_start: self.base_offset + item_start,
                            byte_end: self.base_offset + self.cursor,
                            bit_offset: None,
                            bit_width: None,
                            color_index: group_color,
                            display_value: format!("len={payload_len}"),
                            hex_value: tag_hex,
                            raw_int: tag_int,
                            truncated,
                            children,
                        });
                        tlv_idx += 1;
                    }
                }
            }
        }
        Ok(nodes)
    }

    fn exec_field(
        &mut self,
        type_raw: &str,
        scalar: ScalarType,
        name: &str,
        array: Option<&ArrayLenSpec>,
        bitfields: &[BitfieldItem],
    ) -> Result<HexFieldNode, String> {
        let color_idx = self.next_color();
        let unit_sz = scalar.unit_size();
        let start = self.cursor;

        if let Some(arr_spec) = array {
            let count = match arr_spec {
                ArrayLenSpec::Expr(e) => {
                    let n = self.eval_expr(e)?;
                    if n < 0 {
                        self.warnings.push(format!("数组 {name} 长度为负（{n}），按 0 处理"));
                        0usize
                    } else {
                        n as usize
                    }
                }
                ArrayLenSpec::Remaining { minus } => {
                    let sub = match minus {
                        Some(m) => self.eval_expr(m)?.max(0) as usize,
                        None => 0,
                    };
                    self.remaining().saturating_sub(sub) / unit_sz.max(1)
                }
            };

            let wanted_bytes = count.saturating_mul(unit_sz);
            let avail_bytes = self.remaining().min(wanted_bytes);
            let truncated = avail_bytes < wanted_bytes;
            let slice = &self.bytes[start..start + avail_bytes];
            self.cursor += avail_bytes;

            let display_value = match scalar {
                ScalarType::Ascii => {
                    let text: String = slice
                        .iter()
                        .map(|&b| if (0x20..=0x7E).contains(&b) { b as char } else { '.' })
                        .collect();
                    format!("\"{text}\"")
                }
                ScalarType::Utf8 => format!("\"{}\"", String::from_utf8_lossy(slice)),
                ScalarType::Bytes | ScalarType::U8 => {
                    let preview = slice
                        .iter()
                        .take(16)
                        .map(|b| format!("{b:02X}"))
                        .collect::<Vec<_>>()
                        .join(" ");
                    let suffix = if slice.len() > 16 { " …" } else { "" };
                    format!("{} B · {preview}{suffix}", slice.len())
                }
                _ => {
                    let elem_count = avail_bytes / unit_sz;
                    let mut parts = Vec::new();
                    for idx in 0..elem_count.min(8) {
                        let (_, disp, _, _, _) =
                            self.decode_scalar_value(scalar, &slice[idx * unit_sz..(idx + 1) * unit_sz]);
                        parts.push(disp);
                    }
                    let suffix = if elem_count > 8 { ", …" } else { "" };
                    format!("[{}{suffix}]", parts.join(", "))
                }
            };

            if truncated {
                self.warnings.push(format!(
                    "字段 {name} 需要 {wanted_bytes} B，实际剩余 {avail_bytes} B"
                ));
            }

            return Ok(HexFieldNode {
                id: self.next_id(),
                name: name.to_string(),
                type_label: format!("{type_raw}[{count}]"),
                kind: HexFieldKind::Array,
                byte_start: self.base_offset + start,
                byte_end: self.base_offset + start + avail_bytes,
                bit_offset: None,
                bit_width: None,
                color_index: color_idx,
                display_value,
                hex_value: None,
                raw_int: None,
                truncated,
                children: Vec::new(),
            });
        }

        // Single scalar (or bitfield container)
        if self.remaining() < unit_sz {
            let avail = self.remaining();
            self.cursor += avail;
            self.warnings.push(format!(
                "字段 {name}（{type_raw}）需要 {unit_sz} B，实际剩余 {avail} B"
            ));
            return Ok(HexFieldNode {
                id: self.next_id(),
                name: name.to_string(),
                type_label: type_raw.to_string(),
                kind: HexFieldKind::Scalar,
                byte_start: self.base_offset + start,
                byte_end: self.base_offset + start + avail,
                bit_offset: None,
                bit_width: None,
                color_index: color_idx,
                display_value: "〈字节不足〉".to_string(),
                hex_value: None,
                raw_int: None,
                truncated: true,
                children: Vec::new(),
            });
        }

        let slice = &self.bytes[start..start + unit_sz];
        self.cursor += unit_sz;

        let (kind, display_value, hex_value, raw_int, raw_u64) =
            self.decode_scalar_value(scalar, slice);

        if let Some(iv) = raw_int {
            self.vars.insert(name.to_string(), iv);
        }

        let mut children = Vec::new();
        if !bitfields.is_empty() {
            let container = raw_u64.unwrap_or(0);
            for bf in bitfields {
                let width = bf.msb.saturating_sub(bf.lsb) + 1;
                let mask = if width >= 64 {
                    u64::MAX
                } else {
                    (1u64 << width) - 1
                };
                let val = (container >> bf.lsb) & mask;
                if let Ok(iv) = i64::try_from(val) {
                    self.vars.insert(bf.name.clone(), iv);
                    self.vars.insert(format!("{name}_{}", bf.name), iv);
                }
                let bit_label = if bf.lsb == bf.msb {
                    format!("bit[{}]", bf.lsb)
                } else {
                    format!("bits[{}:{}]", bf.msb, bf.lsb)
                };
                children.push(HexFieldNode {
                    id: self.next_id(),
                    name: bf.name.clone(),
                    type_label: bit_label,
                    kind: HexFieldKind::Bitfield,
                    byte_start: self.base_offset + start,
                    byte_end: self.base_offset + start + unit_sz,
                    bit_offset: Some(bf.lsb),
                    bit_width: Some(width),
                    color_index: color_idx,
                    display_value: format!("{val} (0b{val:0width$b})"),
                    hex_value: Some(format!("0x{val:X}")),
                    raw_int: i64::try_from(val).ok(),
                    truncated: false,
                    children: Vec::new(),
                });
            }
        }

        Ok(HexFieldNode {
            id: self.next_id(),
            name: name.to_string(),
            type_label: type_raw.to_string(),
            kind,
            byte_start: self.base_offset + start,
            byte_end: self.base_offset + start + unit_sz,
            bit_offset: None,
            bit_width: None,
            color_index: color_idx,
            display_value,
            hex_value,
            raw_int,
            truncated: false,
            children,
        })
    }
}

/// Parse and evaluate an extended `# fields:` DSL program against `bytes`.
pub fn evaluate_fields_dsl(
    dsl: &str,
    bytes: &[u8],
    default_endian: Endianness,
) -> Result<(Vec<HexFieldNode>, Vec<String>), String> {
    let toks = tokenize(dsl)?;
    let mut parser = Parser { toks, pos: 0 };
    let program = parser.parse_program()?;

    let mut ctx = EvalCtx {
        bytes,
        base_offset: 0,
        cursor: 0,
        default_endian,
        vars: HashMap::new(),
        node_count: 0,
        color_counter: 0,
        warnings: Vec::new(),
    };
    let nodes = ctx.exec_stmts(&program, 0)?;
    Ok((nodes, ctx.warnings))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_dynamic_arrays_bitfields_if_and_q_format() {
        let dsl = r#"
            u16be head;
            u8 flags { 0..3 mode; 7 err; };
            u8 len;
            if mode == 2 {
                q15le gain;
                u8 payload[len - 2];
            } else {
                u8 payload[len];
            }
            u16le crc;
        "#;
        // head=0xAA55, flags=0x82 (mode=2, err=1), len=4, gain=0x4000 (0.5), payload=[0x11, 0x22], crc=0xE29A (LE 9A E2)
        let bytes = [
            0xAA, 0x55, 0x82, 0x04, 0x00, 0x40, 0x11, 0x22, 0x9A, 0xE2,
        ];
        let (nodes, warnings) = evaluate_fields_dsl(dsl, &bytes, Endianness::Little).unwrap();
        assert!(warnings.is_empty(), "warnings: {warnings:?}");
        assert_eq!(nodes[0].name, "head");
        assert_eq!(nodes[0].hex_value.as_deref(), Some("0xAA55"));
        assert_eq!(nodes[1].children.len(), 2);
        assert_eq!(nodes[1].children[0].raw_int, Some(2));
        assert_eq!(nodes[1].children[1].raw_int, Some(1));
        assert_eq!(nodes[3].name, "gain");
        assert!(nodes[3].display_value.starts_with("0.5"));
        assert_eq!(nodes[4].name, "payload");
        assert_eq!(nodes[4].byte_end - nodes[4].byte_start, 2);
        assert_eq!(nodes[5].name, "crc");
        assert_eq!(nodes[5].hex_value.as_deref(), Some("0xE29A"));
    }

    #[test]
    fn evaluates_tlv_and_repeat_safely() {
        let dsl = r#"
            tlv(u8, u8) {
                0x01: u16le mv;
                0x02: ascii name[..];
            }
        "#;
        // TLV 0: tag=1, len=2, mv=3300 (0x0CE4 -> E4 0C)
        // TLV 1: tag=2, len=3, "FOC"
        let bytes = [0x01, 0x02, 0xE4, 0x0C, 0x02, 0x03, b'F', b'O', b'C'];
        let (nodes, warnings) = evaluate_fields_dsl(dsl, &bytes, Endianness::Little).unwrap();
        assert!(warnings.is_empty());
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].children[2].name, "mv");
        assert_eq!(nodes[0].children[2].display_value, "3300");
        assert_eq!(nodes[1].children[2].name, "name");
        assert_eq!(nodes[1].children[2].display_value, "\"FOC\"");
    }
}
