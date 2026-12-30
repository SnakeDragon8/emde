pub mod c_preprocess;
pub mod cache;
pub mod clangd;
pub mod fold;
pub mod highlight;
mod highlight_inline_asm;
pub mod layout;
pub mod macros;
pub mod project;
pub mod references;
pub mod resolver;
pub mod symbols;

use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use tree_sitter::{Language, Parser, Tree};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SupportedLang {
    C,
    Cpp,
    Rust,
    Python,
    Json,
    Bash,
}

impl SupportedLang {
    const COUNT: usize = 6;

    #[inline]
    fn index(self) -> usize {
        match self {
            Self::C => 0,
            Self::Cpp => 1,
            Self::Rust => 2,
            Self::Python => 3,
            Self::Json => 4,
            Self::Bash => 5,
        }
    }

    pub fn from_alias(lang: &str) -> Option<Self> {
        let trimmed = lang.trim();
        if trimmed.eq_ignore_ascii_case("c") || trimmed.eq_ignore_ascii_case("h") {
            Some(Self::C)
        } else if trimmed.eq_ignore_ascii_case("cpp")
            || trimmed.eq_ignore_ascii_case("c++")
            || trimmed.eq_ignore_ascii_case("cc")
            || trimmed.eq_ignore_ascii_case("cxx")
            || trimmed.eq_ignore_ascii_case("hpp")
            || trimmed.eq_ignore_ascii_case("hh")
        {
            Some(Self::Cpp)
        } else if trimmed.eq_ignore_ascii_case("rs") || trimmed.eq_ignore_ascii_case("rust") {
            Some(Self::Rust)
        } else if trimmed.eq_ignore_ascii_case("py") || trimmed.eq_ignore_ascii_case("python") {
            Some(Self::Python)
        } else if trimmed.eq_ignore_ascii_case("json") || trimmed.eq_ignore_ascii_case("jsonc") {
            Some(Self::Json)
        } else if trimmed.eq_ignore_ascii_case("sh")
            || trimmed.eq_ignore_ascii_case("bash")
            || trimmed.eq_ignore_ascii_case("shell")
            || trimmed.eq_ignore_ascii_case("zsh")
        {
            Some(Self::Bash)
        } else {
            None
        }
    }

    pub fn ts_language(self) -> Language {
        match self {
            Self::C => tree_sitter_c::LANGUAGE.into(),
            Self::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
            Self::Json => tree_sitter_json::LANGUAGE.into(),
            Self::Bash => tree_sitter_bash::LANGUAGE.into(),
        }
    }
}

pub fn make_parser(lang: SupportedLang) -> Option<Parser> {
    let mut parser = Parser::new();
    parser.set_language(&lang.ts_language()).ok()?;
    Some(parser)
}

thread_local! {
    static PARSER_POOL: RefCell<[Option<Parser>; SupportedLang::COUNT]> =
        const { RefCell::new([None, None, None, None, None, None]) };
}

/// Borrow a thread-local Tree-sitter `Parser` for `lang`, eliminating repeated C-heap parser
/// setup/teardown while remaining safe under re-entrant calls on the same thread.
pub fn with_parser<T>(lang: SupportedLang, f: impl FnOnce(&mut Parser) -> T) -> Option<T> {
    let idx = lang.index();
    let pooled = PARSER_POOL.with(|pool| {
        pool.try_borrow_mut()
            .ok()
            .and_then(|mut slots| slots[idx].take())
    });
    let mut parser = match pooled {
        Some(mut p) => {
            p.reset();
            p
        }
        None => make_parser(lang)?,
    };
    let result = f(&mut parser);
    PARSER_POOL.with(|pool| {
        if let Ok(mut slots) = pool.try_borrow_mut() {
            if slots[idx].is_none() {
                slots[idx] = Some(parser);
            }
        }
    });
    Some(result)
}

/// Parse `code` with Tree-sitter using the byte-preserving C/C++ embedded qualifier view so
/// CMSIS/HAL qualifiers (`__IO`, `__I`, `__O`, `__IOM`, `__packed`, `__WEAK`, etc.) never
/// corrupt AST structure while keeping every byte offset 100% aligned with `code`.
pub fn parse_tree_with_prep<'a>(
    lang: SupportedLang,
    code: &'a str,
) -> Option<(Tree, c_preprocess::PreparedCSource<'a>)> {
    let prep = c_preprocess::prepare_c_parse_source(lang, code);
    let tree = with_parser(lang, |parser| parser.parse(prep.parse_str(), None)).flatten()?;
    Some((tree, prep))
}

/// Convenience wrapper returning only the parsed Tree-sitter `Tree`.
pub fn parse_tree(lang: SupportedLang, code: &str) -> Option<Tree> {
    let prep = c_preprocess::prepare_c_parse_source(lang, code);
    with_parser(lang, |parser| parser.parse(prep.parse_str(), None)).flatten()
}
