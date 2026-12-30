//! Lightweight deterministic engineering parameter calculation engine (` ```calc `).
//!
//! Pure-Rust recursive-descent evaluator supporting SI engineering prefixes/units,
//! binary/hex literals, common engineering math functions (`sqrt`, `log10`, `db20`, `parallel`),
//! interactive parameter ranges (`@range(min, max, step)`), live parameter overrides, and
//! design assertions (`assert f_pwm == 20kHz +/- 1%`).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const MAX_EXPR_DEPTH: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum CalcOverrideValue {
    Number(f64),
    Expr(String),
}

impl From<f64> for CalcOverrideValue {
    fn from(v: f64) -> Self {
        Self::Number(v)
    }
}

impl From<String> for CalcOverrideValue {
    fn from(v: String) -> Self {
        Self::Expr(v)
    }
}

impl From<&str> for CalcOverrideValue {
    fn from(v: &str) -> Self {
        Self::Expr(v.to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CalcRangeHint {
    pub min: f64,
    pub max: f64,
    pub step: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CalcRowResult {
    pub line: usize,
    /// `"input"` | `"derived"` | `"expr"` | `"assert"`
    pub kind: String,
    pub name: Option<String>,
    pub expression: String,
    pub value: Option<f64>,
    pub formatted: String,
    pub unit: Option<String>,
    pub hex_value: Option<String>,
    pub note: Option<String>,
    pub range: Option<CalcRangeHint>,
    pub editable: bool,
    pub overridden: bool,
    pub assert_passed: Option<bool>,
    pub assert_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assert_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assert_condition: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CalcBlockResult {
    pub title: Option<String>,
    pub rows: Vec<CalcRowResult>,
    pub assertions_total: usize,
    pub assertions_passed: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CalcProofreadFinding {
    pub line: usize,
    pub severity: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Num(f64, Option<String>),
    Ident(String),
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Caret,
    LParen,
    RParen,
    Comma,
}

fn parse_unit_suffix(suffix: &str) -> Option<(f64, Option<String>)> {
    if suffix.is_empty() {
        return Some((1.0, None));
    }
    if suffix == "%" {
        return Some((0.01, Some("%".to_string())));
    }
    // Binary byte units
    match suffix {
        "B" => return Some((1.0, Some("B".to_string()))),
        "KB" | "KiB" => return Some((1024.0, Some("B".to_string()))),
        "MB" | "MiB" => return Some((1024.0 * 1024.0, Some("B".to_string()))),
        "GB" | "GiB" => return Some((1024.0 * 1024.0 * 1024.0, Some("B".to_string()))),
        _ => {}
    }

    // Bare base units without SI prefix
    if let Some(base) = normalize_base_unit(suffix) {
        return Some((1.0, Some(base)));
    }

    // SI prefix + optional base unit
    let mut chars = suffix.chars();
    let first = chars.next()?;
    let rest = chars.as_str();
    let mult = match first {
        'G' => 1e9,
        'M' => 1e6,
        'k' | 'K' => 1e3,
        'm' => 1e-3,
        'u' | 'µ' | 'μ' => 1e-6,
        'n' => 1e-9,
        'p' => 1e-12,
        _ => return None,
    };
    if rest.is_empty() {
        return Some((mult, None));
    }
    let base = normalize_base_unit(rest)?;
    Some((mult, Some(base)))
}

fn normalize_base_unit(raw: &str) -> Option<String> {
    match raw {
        "Hz" | "hz" => Some("Hz".to_string()),
        "s" | "sec" => Some("s".to_string()),
        "Ohm" | "ohm" | "Ω" | "R" => Some("Ω".to_string()),
        "F" => Some("F".to_string()),
        "H" => Some("H".to_string()),
        "V" => Some("V".to_string()),
        "A" => Some("A".to_string()),
        "W" => Some("W".to_string()),
        "bps" => Some("bps".to_string()),
        "dB" | "db" => Some("dB".to_string()),
        "deg" => Some("deg".to_string()),
        "rad" => Some("rad".to_string()),
        "rpm" | "RPM" => Some("rpm".to_string()),
        "%" => Some("%".to_string()),
        _ => None,
    }
}

fn tokenize(input: &str) -> Result<Vec<Token>, String> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        match ch {
            '+' => {
                tokens.push(Token::Plus);
                i += 1;
            }
            '-' => {
                tokens.push(Token::Minus);
                i += 1;
            }
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    tokens.push(Token::Caret);
                    i += 2;
                } else {
                    tokens.push(Token::Star);
                    i += 1;
                }
            }
            '/' => {
                tokens.push(Token::Slash);
                i += 1;
            }
            '%' => {
                tokens.push(Token::Percent);
                i += 1;
            }
            '^' => {
                tokens.push(Token::Caret);
                i += 1;
            }
            '(' => {
                tokens.push(Token::LParen);
                i += 1;
            }
            ')' => {
                tokens.push(Token::RParen);
                i += 1;
            }
            ',' => {
                tokens.push(Token::Comma);
                i += 1;
            }
            '0'..='9' | '.' => {
                // Hex or binary literal
                if ch == '0' && i + 1 < chars.len() && matches!(chars[i + 1], 'x' | 'X' | 'b' | 'B')
                {
                    let radix = if matches!(chars[i + 1], 'x' | 'X') { 16 } else { 2 };
                    i += 2;
                    let start = i;
                    while i < chars.len()
                        && (chars[i].is_digit(radix) || chars[i] == '_')
                    {
                        i += 1;
                    }
                    let digits: String = chars[start..i].iter().filter(|&&c| c != '_').collect();
                    let val = u64::from_str_radix(&digits, radix)
                        .map_err(|_| format!("无效数字字面量：0{}{digits}", if radix == 16 { "x" } else { "b" }))?;
                    tokens.push(Token::Num(val as f64, None));
                    continue;
                }

                // Decimal / scientific literal
                let start = i;
                let mut seen_dot = false;
                while i < chars.len() {
                    let c = chars[i];
                    if c.is_ascii_digit() || c == '_' {
                        i += 1;
                    } else if c == '.' && !seen_dot {
                        seen_dot = true;
                        i += 1;
                    } else {
                        break;
                    }
                }
                // Optional scientific exponent `e+3` / `E-6`
                if i < chars.len() && matches!(chars[i], 'e' | 'E') {
                    let save = i;
                    i += 1;
                    if i < chars.len() && matches!(chars[i], '+' | '-') {
                        i += 1;
                    }
                    let exp_start = i;
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                    if i == exp_start {
                        i = save;
                    }
                }
                let num_str: String = chars[start..i].iter().filter(|&&c| c != '_').collect();
                let base_val = num_str
                    .parse::<f64>()
                    .map_err(|_| format!("无效数值：{num_str}"))?;

                // Optional attached SI/unit suffix (e.g. `168MHz`, `10k`, `100nF`, `3.3V`, `5%`)
                let unit_start = i;
                while i < chars.len()
                    && (chars[i].is_ascii_alphabetic()
                        || matches!(chars[i], 'µ' | 'μ' | 'Ω' | '%'))
                {
                    i += 1;
                }
                let suffix: String = chars[unit_start..i].iter().collect();
                if suffix.is_empty() {
                    tokens.push(Token::Num(base_val, None));
                } else if let Some((mult, unit)) = parse_unit_suffix(&suffix) {
                    tokens.push(Token::Num(base_val * mult, unit));
                } else {
                    return Err(format!("未知工程单位后缀：`{suffix}`"));
                }
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                    i += 1;
                }
                let ident: String = chars[start..i].iter().collect();
                tokens.push(Token::Ident(ident));
            }
            other => return Err(format!("表达式中存在非法字符：`{other}`")),
        }
    }
    Ok(tokens)
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
    env: &'a BTreeMap<String, f64>,
    used_vars: Vec<String>,
    inferred_unit: Option<String>,
    depth: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&Token> {
        let tok = self.tokens.get(self.pos);
        if tok.is_some() {
            self.pos += 1;
        }
        tok
    }

    fn parse_expr(&mut self) -> Result<f64, String> {
        self.depth += 1;
        if self.depth > MAX_EXPR_DEPTH {
            return Err("表达式嵌套层级过深".to_string());
        }
        let val = self.parse_add_sub();
        self.depth -= 1;
        val
    }

    fn parse_add_sub(&mut self) -> Result<f64, String> {
        let mut lhs = self.parse_mul_div()?;
        loop {
            match self.peek() {
                Some(Token::Plus) => {
                    self.next();
                    lhs += self.parse_mul_div()?;
                }
                Some(Token::Minus) => {
                    self.next();
                    lhs -= self.parse_mul_div()?;
                }
                _ => break,
            }
        }
        Ok(lhs)
    }

    fn parse_mul_div(&mut self) -> Result<f64, String> {
        let mut lhs = self.parse_power()?;
        loop {
            match self.peek() {
                Some(Token::Star) => {
                    self.next();
                    lhs *= self.parse_power()?;
                }
                Some(Token::Slash) => {
                    self.next();
                    let rhs = self.parse_power()?;
                    if rhs == 0.0 {
                        return Err("除数不能为 0".to_string());
                    }
                    lhs /= rhs;
                }
                Some(Token::Percent) => {
                    self.next();
                    let rhs = self.parse_power()?;
                    if rhs == 0.0 {
                        return Err("取模除数不能为 0".to_string());
                    }
                    lhs %= rhs;
                }
                _ => break,
            }
        }
        Ok(lhs)
    }

    fn parse_power(&mut self) -> Result<f64, String> {
        let base = self.parse_unary()?;
        if matches!(self.peek(), Some(Token::Caret)) {
            self.next();
            let exp = self.parse_power()?;
            return Ok(base.powf(exp));
        }
        Ok(base)
    }

    fn parse_unary(&mut self) -> Result<f64, String> {
        match self.peek() {
            Some(Token::Plus) => {
                self.next();
                self.parse_unary()
            }
            Some(Token::Minus) => {
                self.next();
                Ok(-self.parse_unary()?)
            }
            _ => self.parse_primary(),
        }
    }

    fn parse_primary(&mut self) -> Result<f64, String> {
        match self.next().cloned() {
            Some(Token::Num(v, unit)) => {
                if self.inferred_unit.is_none() && unit.is_some() {
                    self.inferred_unit = unit;
                }
                Ok(v)
            }
            Some(Token::LParen) => {
                let v = self.parse_expr()?;
                if !matches!(self.next(), Some(Token::RParen)) {
                    return Err("缺少右括号 `)`".to_string());
                }
                Ok(v)
            }
            Some(Token::Ident(name)) => {
                if matches!(self.peek(), Some(Token::LParen)) {
                    self.next(); // consume `(`
                    let mut args = Vec::new();
                    if !matches!(self.peek(), Some(Token::RParen)) {
                        loop {
                            args.push(self.parse_expr()?);
                            if matches!(self.peek(), Some(Token::Comma)) {
                                self.next();
                            } else {
                                break;
                            }
                        }
                    }
                    if !matches!(self.next(), Some(Token::RParen)) {
                        return Err(format!("函数 `{name}` 缺少右括号 `)`"));
                    }
                    eval_builtin_fn(&name, &args)
                } else {
                    match name.as_str() {
                        "pi" | "PI" => Ok(std::f64::consts::PI),
                        "e" | "E" => Ok(std::f64::consts::E),
                        _ => {
                            if let Some(&v) = self.env.get(&name) {
                                self.used_vars.push(name);
                                Ok(v)
                            } else {
                                Err(format!("未定义变量：`{name}`"))
                            }
                        }
                    }
                }
            }
            Some(other) => Err(format!("意外的语法单元：{other:?}")),
            None => Err("表达式不完整".to_string()),
        }
    }
}

fn eval_builtin_fn(name: &str, args: &[f64]) -> Result<f64, String> {
    let expect_n = |n: usize| -> Result<(), String> {
        if args.len() != n {
            Err(format!("函数 `{name}` 需要 {n} 个参数，实际 {} 个", args.len()))
        } else {
            Ok(())
        }
    };
    match name.to_ascii_lowercase().as_str() {
        "sqrt" => {
            expect_n(1)?;
            if args[0] < 0.0 {
                return Err("sqrt 参数不能为负数".to_string());
            }
            Ok(args[0].sqrt())
        }
        "abs" => {
            expect_n(1)?;
            Ok(args[0].abs())
        }
        "floor" => {
            expect_n(1)?;
            Ok(args[0].floor())
        }
        "ceil" => {
            expect_n(1)?;
            Ok(args[0].ceil())
        }
        "round" => {
            expect_n(1)?;
            Ok(args[0].round())
        }
        "exp" => {
            expect_n(1)?;
            Ok(args[0].exp())
        }
        "ln" => {
            expect_n(1)?;
            if args[0] <= 0.0 {
                return Err("ln 参数必须大于 0".to_string());
            }
            Ok(args[0].ln())
        }
        "log" | "log10" => {
            expect_n(1)?;
            if args[0] <= 0.0 {
                return Err("log10 参数必须大于 0".to_string());
            }
            Ok(args[0].log10())
        }
        "log2" => {
            expect_n(1)?;
            if args[0] <= 0.0 {
                return Err("log2 参数必须大于 0".to_string());
            }
            Ok(args[0].log2())
        }
        "sin" => {
            expect_n(1)?;
            Ok(args[0].sin())
        }
        "cos" => {
            expect_n(1)?;
            Ok(args[0].cos())
        }
        "tan" => {
            expect_n(1)?;
            Ok(args[0].tan())
        }
        "asin" => {
            expect_n(1)?;
            Ok(args[0].asin())
        }
        "acos" => {
            expect_n(1)?;
            Ok(args[0].acos())
        }
        "atan" => {
            expect_n(1)?;
            Ok(args[0].atan())
        }
        "atan2" => {
            expect_n(2)?;
            Ok(args[0].atan2(args[1]))
        }
        "pow" => {
            expect_n(2)?;
            Ok(args[0].powf(args[1]))
        }
        "min" => {
            if args.is_empty() {
                return Err("min 至少需要 1 个参数".to_string());
            }
            Ok(args.iter().copied().fold(f64::INFINITY, f64::min))
        }
        "max" => {
            if args.is_empty() {
                return Err("max 至少需要 1 个参数".to_string());
            }
            Ok(args.iter().copied().fold(f64::NEG_INFINITY, f64::max))
        }
        "db20" => {
            expect_n(1)?;
            if args[0] <= 0.0 {
                return Err("db20 参数必须大于 0".to_string());
            }
            Ok(20.0 * args[0].log10())
        }
        "db10" => {
            expect_n(1)?;
            if args[0] <= 0.0 {
                return Err("db10 参数必须大于 0".to_string());
            }
            Ok(10.0 * args[0].log10())
        }
        "parallel" => {
            if args.len() < 2 {
                return Err("parallel 至少需要 2 个参数".to_string());
            }
            let mut inv_sum = 0.0;
            for &v in args {
                if v == 0.0 {
                    return Ok(0.0);
                }
                inv_sum += 1.0 / v;
            }
            if inv_sum == 0.0 {
                return Err("parallel 计算除零".to_string());
            }
            Ok(1.0 / inv_sum)
        }
        "bitand" => {
            expect_n(2)?;
            Ok(((args[0] as i64) & (args[1] as i64)) as f64)
        }
        "bitor" => {
            expect_n(2)?;
            Ok(((args[0] as i64) | (args[1] as i64)) as f64)
        }
        "bitxor" => {
            expect_n(2)?;
            Ok(((args[0] as i64) ^ (args[1] as i64)) as f64)
        }
        "shl" => {
            expect_n(2)?;
            let shift = (args[1] as u32).min(63);
            Ok(((args[0] as u64).wrapping_shl(shift)) as f64)
        }
        "shr" => {
            expect_n(2)?;
            let shift = (args[1] as u32).min(63);
            Ok(((args[0] as u64).wrapping_shr(shift)) as f64)
        }
        _ => Err(format!("未知函数：`{name}`")),
    }
}

fn eval_expression(
    expr: &str,
    env: &BTreeMap<String, f64>,
) -> Result<(f64, Vec<String>, Option<String>), String> {
    let tokens = tokenize(expr)?;
    if tokens.is_empty() {
        return Err("表达式为空".to_string());
    }
    let mut parser = Parser {
        tokens: &tokens,
        pos: 0,
        env,
        used_vars: Vec::new(),
        inferred_unit: None,
        depth: 0,
    };
    let val = parser.parse_expr()?;
    if parser.pos < parser.tokens.len() {
        return Err("表达式末尾存在多余内容".to_string());
    }
    if !val.is_finite() {
        return Err("计算结果超出有限数值范围（NaN / Inf）".to_string());
    }
    Ok((val, parser.used_vars, parser.inferred_unit))
}

fn split_code_and_comment(line: &str) -> (&str, Option<&str>) {
    if let Some(idx) = line.find("//") {
        return (line[..idx].trim(), Some(line[idx + 2..].trim()));
    }
    if let Some(idx) = line.find('#') {
        return (line[..idx].trim(), Some(line[idx + 1..].trim()));
    }
    (line.trim(), None)
}

fn parse_comment_annotations(comment: &str) -> (Option<CalcRangeHint>, Option<String>, Option<String>) {
    let mut range: Option<CalcRangeHint> = None;
    let mut unit: Option<String> = None;
    let mut rest = comment.to_string();

    if let Some(idx) = rest.find("@range(") {
        if let Some(end_rel) = rest[idx + 7..].find(')') {
            let inside = &rest[idx + 7..idx + 7 + end_rel];
            let nums: Vec<f64> = inside
                .split(',')
                .filter_map(|s| eval_expression(s.trim(), &BTreeMap::new()).ok().map(|v| v.0))
                .collect();
            if nums.len() >= 2 && nums[1] > nums[0] {
                let step = nums.get(2).copied().filter(|&s| s > 0.0).unwrap_or_else(|| {
                    let span = nums[1] - nums[0];
                    if span >= 10.0 { 1.0 } else { span / 100.0 }
                });
                range = Some(CalcRangeHint {
                    min: nums[0],
                    max: nums[1],
                    step,
                });
            }
            rest = format!("{}{}", &rest[..idx], &rest[idx + 8 + end_rel..]);
        }
    }

    if let Some(idx) = rest.find("@unit(") {
        if let Some(end_rel) = rest[idx + 6..].find(')') {
            let u = rest[idx + 6..idx + 6 + end_rel].trim().to_string();
            if !u.is_empty() {
                unit = normalize_base_unit(&u).or(Some(u));
            }
            rest = format!("{}{}", &rest[..idx], &rest[idx + 7 + end_rel..]);
        }
    }

    let note = rest.trim().to_string();
    (range, unit, if note.is_empty() { None } else { Some(note) })
}

pub fn format_engineering_value(val: f64, unit: Option<&str>) -> String {
    if !val.is_finite() {
        return "NaN".to_string();
    }
    if unit == Some("%") {
        let pct = val * 100.0;
        return format!("{}%", trim_float(pct, 3));
    }
    if unit == Some("B") && val >= 0.0 {
        return crate::memmap::format_byte_size(val.round() as u64);
    }

    let abs = val.abs();
    if let Some(u) = unit {
        let (scale, prefix) = if abs == 0.0 {
            (1.0, "")
        } else if abs >= 1e9 {
            (1e9, "G")
        } else if abs >= 1e6 {
            (1e6, "M")
        } else if abs >= 1e3 {
            (1e3, "k")
        } else if abs >= 1.0 {
            (1.0, "")
        } else if abs >= 1e-3 {
            (1e-3, "m")
        } else if abs >= 1e-6 {
            (1e-6, "µ")
        } else if abs >= 1e-9 {
            (1e-9, "n")
        } else {
            (1e-12, "p")
        };
        return format!("{} {prefix}{u}", trim_float(val / scale, 4));
    }

    if abs == 0.0 {
        return "0".to_string();
    }
    if (val - val.round()).abs() < 1e-9 && abs < 1e15 {
        return format!("{}", val.round() as i64);
    }
    if !(1e-4..1e9).contains(&abs) {
        return format!("{val:.4e}");
    }
    trim_float(val, 4)
}

fn trim_float(v: f64, decimals: usize) -> String {
    let s = format!("{v:.decimals$}");
    if !s.contains('.') {
        return s;
    }
    let trimmed = s.trim_end_matches('0').trim_end_matches('.');
    if trimmed == "-0" {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

fn maybe_hex_int(v: f64) -> Option<String> {
    if v.is_finite() && v >= 0.0 && v <= u32::MAX as f64 && (v - v.round()).abs() < 1e-9 {
        let n = v.round() as u64;
        if n >= 16 {
            return Some(format!("0x{n:X}"));
        }
    }
    None
}

fn is_valid_ident(s: &str) -> bool {
    !s.is_empty()
        && s.chars().enumerate().all(|(idx, c)| {
            (idx == 0 && (c.is_ascii_alphabetic() || c == '_'))
                || (idx > 0 && (c.is_ascii_alphanumeric() || c == '_'))
        })
}

fn split_assignment(code: &str) -> Option<(&str, &str)> {
    // Reject `==`, `!=`, `<=`, `>=`
    let bytes = code.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'=' {
            let prev = i.checked_sub(1).map(|p| bytes[p]);
            let next = bytes.get(i + 1).copied();
            if matches!(prev, Some(b'=' | b'!' | b'<' | b'>')) || next == Some(b'=') {
                continue;
            }
            let lhs = code[..i].trim();
            let rhs = code[i + 1..].trim();
            if is_valid_ident(lhs) {
                return Some((lhs, rhs));
            }
            return None;
        }
    }
    None
}

struct EvaluatedAssert {
    passed: bool,
    detail: String,
    value: Option<f64>,
    target: Option<String>,
    condition: String,
}

fn eval_assert_line(
    rest: &str,
    env: &BTreeMap<String, f64>,
) -> Result<EvaluatedAssert, String> {
    let ops = ["==", "!=", "<=", ">=", "<", ">"];
    let mut found: Option<(&str, usize)> = None;
    for op in ops {
        if let Some(pos) = rest.find(op) {
            found = Some((op, pos));
            break;
        }
    }
    let (op, pos) = found.ok_or_else(|| "assert 缺少比较运算符（==, !=, <=, >=, <, >）".to_string())?;
    let lhs_str = rest[..pos].trim();
    let rhs_full = rest[pos + op.len()..].trim();

    let (rhs_str, tol_str) = if let Some(t_idx) = rhs_full.find("+/-") {
        (rhs_full[..t_idx].trim(), Some(rhs_full[t_idx + 3..].trim()))
    } else if let Some(t_idx) = rhs_full.find('±') {
        (rhs_full[..t_idx].trim(), Some(rhs_full[t_idx + '±'.len_utf8()..].trim()))
    } else {
        (rhs_full, None)
    };

    let (lhs, _, lhs_unit) = eval_expression(lhs_str, env)?;
    let (rhs, _, rhs_unit) = eval_expression(rhs_str, env)?;
    let unit = rhs_unit.or(lhs_unit);

    let tol_abs = if let Some(ts) = tol_str {
        if let Some(pct_part) = ts.strip_suffix('%') {
            let pct = eval_expression(pct_part.trim(), env)?.0;
            rhs.abs() * (pct.abs() / 100.0)
        } else {
            eval_expression(ts, env)?.0.abs()
        }
    } else {
        rhs.abs().max(1.0) * 1e-9
    };

    let passed = match op {
        "==" => (lhs - rhs).abs() <= tol_abs,
        "!=" => (lhs - rhs).abs() > tol_abs,
        "<=" => lhs <= rhs + tol_abs,
        ">=" => lhs >= rhs - tol_abs,
        "<" => lhs < rhs,
        ">" => lhs > rhs,
        _ => false,
    };

    let lhs_fmt = format_engineering_value(lhs, unit.as_deref());
    let rhs_fmt = format_engineering_value(rhs, unit.as_deref());
    let detail = if let Some(ts) = tol_str {
        format!("{lhs_fmt} {op} {rhs_fmt} ± {ts}")
    } else {
        format!("{lhs_fmt} {op} {rhs_fmt}")
    };
    let condition = if let Some(ts) = tol_str {
        format!("{op} {rhs_str} ± {ts}")
    } else {
        format!("{op} {rhs_str}")
    };
    let target = if is_valid_ident(lhs_str) {
        Some(lhs_str.to_string())
    } else {
        None
    };
    Ok(EvaluatedAssert {
        passed,
        detail,
        value: Some(lhs),
        target,
        condition,
    })
}

pub fn analyze_calc_block(
    code: &str,
    overrides: Option<&BTreeMap<String, CalcOverrideValue>>,
) -> CalcBlockResult {
    let mut title: Option<String> = None;
    let mut env: BTreeMap<String, f64> = BTreeMap::new();
    let mut rows: Vec<CalcRowResult> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut assertions_total = 0usize;
    let mut assertions_passed = 0usize;

    for (idx, raw_line) in code.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed_all = raw_line.trim();
        if trimmed_all.is_empty() {
            continue;
        }
        // Title directive: `# title: ...`
        if let Some(rest) = trimmed_all.strip_prefix('#').or_else(|| trimmed_all.strip_prefix("//")) {
            let r = rest.trim();
            if let Some(t) = r
                .strip_prefix("title:")
                .or_else(|| r.strip_prefix("Title:"))
            {
                let clean = t.trim().trim_matches('"').trim_matches('\'');
                if !clean.is_empty() {
                    title = Some(clean.to_string());
                }
            }
            continue;
        }

        let (expr_part, comment_part) = split_code_and_comment(raw_line);
        if expr_part.is_empty() {
            continue;
        }
        let (range_hint, unit_hint, note) = comment_part
            .map(parse_comment_annotations)
            .unwrap_or((None, None, None));

        // Assertion statement
        if let Some(assert_body) = expr_part
            .strip_prefix("assert ")
            .or_else(|| expr_part.strip_prefix("assert\t"))
        {
            assertions_total += 1;
            match eval_assert_line(assert_body.trim(), &env) {
                Ok(ev) => {
                    if ev.passed {
                        assertions_passed += 1;
                    } else {
                        errors.push(format!("第 {line_no} 行断言未通过：{}", ev.detail));
                    }
                    rows.push(CalcRowResult {
                        line: line_no,
                        kind: "assert".to_string(),
                        name: None,
                        expression: assert_body.trim().to_string(),
                        value: ev.value,
                        formatted: if ev.passed { "PASS".to_string() } else { "FAIL".to_string() },
                        unit: None,
                        hex_value: None,
                        note,
                        range: None,
                        editable: false,
                        overridden: false,
                        assert_passed: Some(ev.passed),
                        assert_detail: Some(ev.detail),
                        assert_target: ev.target,
                        assert_condition: Some(ev.condition),
                        error: None,
                    });
                }
                Err(e) => {
                    errors.push(format!("第 {line_no} 行：{e}"));
                    rows.push(CalcRowResult {
                        line: line_no,
                        kind: "assert".to_string(),
                        name: None,
                        expression: assert_body.trim().to_string(),
                        value: None,
                        formatted: "ERR".to_string(),
                        unit: None,
                        hex_value: None,
                        note,
                        range: None,
                        editable: false,
                        overridden: false,
                        assert_passed: Some(false),
                        assert_detail: None,
                        assert_target: None,
                        assert_condition: None,
                        error: Some(e),
                    });
                }
            }
            continue;
        }

        // Assignment statement `var = expr`
        if let Some((var_name, rhs)) = split_assignment(expr_part) {
            match eval_expression(rhs, &env) {
                Ok((base_val, used_vars, inferred_unit)) => {
                    let is_input = used_vars.is_empty();
                    let raw_override = if is_input {
                        overrides.and_then(|m| m.get(var_name))
                    } else {
                        None
                    };
                    let mut override_error: Option<String> = None;
                    let mut override_unit: Option<String> = None;
                    let effective_val = match raw_override {
                        Some(CalcOverrideValue::Number(n)) if n.is_finite() => *n,
                        Some(CalcOverrideValue::Number(_)) => {
                            override_error = Some(format!("`{var_name}` 覆盖值不是有效数值"));
                            base_val
                        }
                        Some(CalcOverrideValue::Expr(raw_expr)) => {
                            match eval_expression(raw_expr.trim(), &BTreeMap::new()) {
                                Ok((v, _, u)) => {
                                    override_unit = u;
                                    v
                                }
                                Err(e) => {
                                    override_error = Some(e);
                                    base_val
                                }
                            }
                        }
                        None => base_val,
                    };
                    if let Some(ref e) = override_error {
                        errors.push(format!("第 {line_no} 行 `{var_name}`：{e}"));
                    }
                    let final_unit = unit_hint.or(override_unit).or(inferred_unit);
                    env.insert(var_name.to_string(), effective_val);
                    let formatted =
                        format_engineering_value(effective_val, final_unit.as_deref());
                    let hex_value = if final_unit.is_none() {
                        maybe_hex_int(effective_val)
                    } else {
                        None
                    };
                    rows.push(CalcRowResult {
                        line: line_no,
                        kind: if is_input { "input" } else { "derived" }.to_string(),
                        name: Some(var_name.to_string()),
                        expression: rhs.to_string(),
                        value: Some(effective_val),
                        formatted,
                        unit: final_unit,
                        hex_value,
                        note,
                        range: if is_input { range_hint } else { None },
                        editable: is_input,
                        overridden: raw_override.is_some(),
                        assert_passed: None,
                        assert_detail: None,
                        assert_target: None,
                        assert_condition: None,
                        error: override_error,
                    });
                }
                Err(e) => {
                    errors.push(format!("第 {line_no} 行 `{var_name}`：{e}"));
                    rows.push(CalcRowResult {
                        line: line_no,
                        kind: "derived".to_string(),
                        name: Some(var_name.to_string()),
                        expression: rhs.to_string(),
                        value: None,
                        formatted: "ERR".to_string(),
                        unit: unit_hint,
                        hex_value: None,
                        note,
                        range: None,
                        editable: false,
                        overridden: false,
                        assert_passed: None,
                        assert_detail: None,
                        assert_target: None,
                        assert_condition: None,
                        error: Some(e),
                    });
                }
            }
            continue;
        }

        // Standalone expression
        match eval_expression(expr_part, &env) {
            Ok((val, _, inferred_unit)) => {
                let final_unit = unit_hint.or(inferred_unit);
                let formatted = format_engineering_value(val, final_unit.as_deref());
                let hex_value = if final_unit.is_none() {
                    maybe_hex_int(val)
                } else {
                    None
                };
                rows.push(CalcRowResult {
                    line: line_no,
                    kind: "expr".to_string(),
                    name: None,
                    expression: expr_part.to_string(),
                    value: Some(val),
                    formatted,
                    unit: final_unit,
                    hex_value,
                    note,
                    range: None,
                    editable: false,
                    overridden: false,
                    assert_passed: None,
                    assert_detail: None,
                    assert_target: None,
                    assert_condition: None,
                    error: None,
                });
            }
            Err(e) => {
                errors.push(format!("第 {line_no} 行：{e}"));
                rows.push(CalcRowResult {
                    line: line_no,
                    kind: "expr".to_string(),
                    name: None,
                    expression: expr_part.to_string(),
                    value: None,
                    formatted: "ERR".to_string(),
                    unit: unit_hint,
                    hex_value: None,
                    note,
                    range: None,
                    editable: false,
                    overridden: false,
                    assert_passed: None,
                    assert_detail: None,
                    assert_target: None,
                    assert_condition: None,
                    error: Some(e),
                });
            }
        }
    }

    CalcBlockResult {
        title,
        rows,
        assertions_total,
        assertions_passed,
        errors,
    }
}

/// Scan all ```` ```calc ```` blocks in a Markdown document for failed assertions or parse errors.
pub fn scan_markdown_calc_proofread(markdown: &str) -> Vec<CalcProofreadFinding> {
    let mut findings = Vec::new();
    let lines: Vec<&str> = markdown.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        if let Some(rest) = trimmed.strip_prefix("```").or_else(|| trimmed.strip_prefix("~~~")) {
            let fence_ch = trimmed.as_bytes()[0];
            let fence_len = trimmed.bytes().take_while(|&b| b == fence_ch).count();
            let lang = rest
                .trim_start_matches(fence_ch as char)
                .split_whitespace()
                .next()
                .unwrap_or("");
            let start_line = i + 1;
            i += 1;
            let mut body = Vec::new();
            while i < lines.len() {
                let lt = lines[i].trim_start();
                let close_len = lt.bytes().take_while(|&b| b == fence_ch).count();
                if close_len >= fence_len && lt[close_len..].trim().is_empty() {
                    i += 1;
                    break;
                }
                body.push(lines[i]);
                i += 1;
            }
            if lang.eq_ignore_ascii_case("calc") {
                let res = analyze_calc_block(&body.join("\n"), None);
                for err in res.errors {
                    findings.push(CalcProofreadFinding {
                        line: start_line,
                        severity: "warning".to_string(),
                        title: format!(
                            "工程计算校验异常：{}",
                            res.title.as_deref().unwrap_or("calc")
                        ),
                        detail: err,
                    });
                }
            }
            continue;
        }
        i += 1;
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_stm32_pwm_and_rc_filter_with_si_units_and_assertions() {
        let src = r#"
# title: TIM1 20 kHz 中心对齐 PWM 与 RC 滤波
f_clk = 168MHz
psc = 0            # @range(0, 15, 1) 预分频
arr = 4199         # @range(100, 10000, 1) 自动重装载
f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz) 中心对齐 PWM 频率
assert f_pwm == 20kHz +/- 0.1%

r1 = 10kOhm
c1 = 10nF
fc = 1 / (2 * pi * r1 * c1) # @unit(Hz) 一阶低通截止频率
assert fc > 1kHz
"#;
        let res = analyze_calc_block(src, None);
        assert!(res.errors.is_empty(), "errors: {:?}", res.errors);
        assert_eq!(res.title.as_deref(), Some("TIM1 20 kHz 中心对齐 PWM 与 RC 滤波"));
        assert_eq!(res.assertions_total, 2);
        assert_eq!(res.assertions_passed, 2);
        let f_pwm = res.rows.iter().find(|r| r.name.as_deref() == Some("f_pwm")).unwrap();
        assert!((f_pwm.value.unwrap() - 20_000.0).abs() < 1e-3);
        assert_eq!(f_pwm.formatted, "20 kHz");
        let arr = res.rows.iter().find(|r| r.name.as_deref() == Some("arr")).unwrap();
        assert!(arr.editable);
        assert_eq!(arr.range.as_ref().unwrap().max, 10_000.0);
    }

    #[test]
    fn supports_live_overrides_and_parallel_resistors() {
        let src = r#"
r1 = 10kOhm
r2 = 10kOhm
r_eq = parallel(r1, r2) # @unit(Ohm)
assert r_eq == 7.5kOhm +/- 1%
"#;
        let mut ov = BTreeMap::new();
        ov.insert("r2".to_string(), CalcOverrideValue::from(30_000.0));
        let res = analyze_calc_block(src, Some(&ov));
        assert!(res.errors.is_empty());
        let r_eq = res.rows.iter().find(|r| r.name.as_deref() == Some("r_eq")).unwrap();
        assert!((r_eq.value.unwrap() - 7500.0).abs() < 1e-6);
        assert_eq!(r_eq.formatted, "7.5 kΩ");
        let a_row = res.rows.iter().find(|r| r.kind == "assert").unwrap();
        assert_eq!(a_row.assert_target.as_deref(), Some("r_eq"));
        assert_eq!(a_row.assert_condition.as_deref(), Some("== 7.5kOhm ± 1%"));

        // Engineering-unit string override ("30kOhm") should evaluate identically
        let mut ov_expr = BTreeMap::new();
        ov_expr.insert("r2".to_string(), CalcOverrideValue::from("30kOhm"));
        let res_expr = analyze_calc_block(src, Some(&ov_expr));
        assert!(res_expr.errors.is_empty());
        let r_eq2 = res_expr
            .rows
            .iter()
            .find(|r| r.name.as_deref() == Some("r_eq"))
            .unwrap();
        assert!((r_eq2.value.unwrap() - 7500.0).abs() < 1e-6);
    }

    #[test]
    fn proofread_flags_failed_calc_assert() {
        let md = "```calc\nf = 1kHz\nassert f == 2kHz +/- 1%\n```\n";
        let findings = scan_markdown_calc_proofread(md);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].line, 1);
    }
}
