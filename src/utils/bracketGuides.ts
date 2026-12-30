/**
 * Shared Rainbow Brackets (`()`, `{}`, `[]`) & Dashed Vertical Scope Guide scanner.
 * Used identically by CodeMirror main code blocks and Right Inspector Context Window.
 * Skips comments (`//`, `/* ... *\/`) and string/char literals (`"..."`, `'...'`).
 */

import { isAsmLang, isLinkerLang } from "./asmLdShared";

export const RAINBOW_LEVELS = 4;

export interface BracketToken {
  /** UTF-16 offset in full source text */
  pos: number;
  /** 0-based line index */
  line: number;
  /** 0-based UTF-16 column within line */
  col: number;
  /** Bracket character */
  ch: string;
  /** Nesting color bucket (0..RAINBOW_LEVELS-1) */
  depth: number;
  /** Matching partner UTF-16 offset, if matched */
  matchPos?: number;
  /** True when closing bracket had no matching opener */
  unmatched?: boolean;
}

export interface ScopeGuide {
  /** 0-based opening line index */
  startLine: number;
  /** 0-based closing line index */
  endLine: number;
  /** Visual column (tab = 4 columns) where the vertical dashed guide drops */
  guideCol: number;
  /** Rainbow level matching the opening/closing bracket pair */
  depth: number;
  /** UTF-16 offset of opening bracket */
  openPos: number;
  /** UTF-16 offset of closing bracket */
  closePos: number;
}

export interface BracketGuideAnalysis {
  brackets: BracketToken[];
  /** Fast lookup from UTF-16 offset to BracketToken */
  byPos: Map<number, BracketToken>;
  /** Multi-line matched scope vertical guide spans */
  scopes: ScopeGuide[];
}

function visualIndentOfLine(line: string): number {
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

const MATCH_OPEN: Record<string, string> = {
  ")": "(",
  "}": "{",
  "]": "[",
};

type SingleQuoteMode = "none" | "string" | "rustChar" | "vhdlChar" | "cChar";

interface LexicalProfile {
  cStyleComments: boolean;
  hashComment: "none" | "always" | "asm";
  semicolonComment: "none" | "always" | "lineStart";
  atComment: boolean;
  dashComment: boolean;
  singleQuoteMode: SingleQuoteMode;
  cppDigitSeparator: boolean;
}

const HASH_ONLY_LANGS = new Set([
  "py",
  "python",
  "sh",
  "bash",
  "zsh",
  "shell",
  "yaml",
  "yml",
  "toml",
  "make",
  "makefile",
  "mk",
  "cmake",
  "kconfig",
  "defconfig",
  "dockerfile",
  "perl",
  "ruby",
  "rb",
  "r",
]);

const SINGLE_QUOTE_STRING_LANGS = new Set([
  "py",
  "python",
  "js",
  "javascript",
  "jsx",
  "ts",
  "typescript",
  "tsx",
  "sh",
  "bash",
  "zsh",
  "shell",
  "yaml",
  "yml",
  "toml",
  "sql",
  "lua",
  "html",
  "xml",
  "svg",
  "css",
  "scss",
  "rb",
  "ruby",
  "perl",
  "php",
]);

/**
 * Languages where `'` is NEVER a string/char quote delimiter:
 * - Verilog / SystemVerilog (`32'd0`, `14'h0002`, `'0`, `'{a, b}`, `int'(x)`)
 * - Linker scripts, Makefiles, CMake, Kconfig, INI, Lisp family
 */
const NO_SINGLE_QUOTE_LANGS = new Set([
  "v",
  "sv",
  "vh",
  "svh",
  "verilog",
  "systemverilog",
  "make",
  "makefile",
  "mk",
  "cmake",
  "kconfig",
  "defconfig",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "lisp",
  "elisp",
  "scheme",
  "clj",
  "clojure",
]);

function resolveLexicalProfile(lang?: string): LexicalProfile {
  const norm = (lang || "").trim().toLowerCase();
  const asmMode = norm ? isAsmLang(norm) : false;
  const ldMode = norm ? isLinkerLang(norm) : false;
  const isRust = norm === "rs" || norm === "rust";
  const isVhdl = norm === "vhd" || norm === "vhdl";
  const isIni = norm === "ini" || norm === "cfg" || norm === "conf";
  const isDashComment = norm === "sql" || norm === "lua" || isVhdl || norm === "ada";
  const isHashOnly = HASH_ONLY_LANGS.has(norm);
  const isCLike = !norm || /^(c|h|cpp|c\+\+|cc|cxx|hpp|hh|hxx)$/.test(norm);

  let singleQuoteMode: SingleQuoteMode;
  if (NO_SINGLE_QUOTE_LANGS.has(norm) || ldMode) {
    singleQuoteMode = "none";
  } else if (SINGLE_QUOTE_STRING_LANGS.has(norm)) {
    singleQuoteMode = "string";
  } else if (isRust) {
    singleQuoteMode = "rustChar";
  } else if (isVhdl) {
    singleQuoteMode = "vhdlChar";
  } else {
    singleQuoteMode = "cChar";
  }

  return {
    cStyleComments: !isHashOnly && !isIni && !isDashComment,
    hashComment: asmMode ? "asm" : isHashOnly || ldMode || isIni ? "always" : "none",
    semicolonComment: asmMode || isIni ? "always" : ldMode ? "lineStart" : "none",
    atComment: asmMode,
    dashComment: isDashComment,
    singleQuoteMode,
    cppDigitSeparator: isCLike,
  };
}

function isWordOrHexChar(ch: string): boolean {
  return ch.length === 1 && /[0-9A-Za-z_]/.test(ch);
}

/**
 * Checks whether a `'` at index `i` in Rust starts a valid character literal (`'a'`, `'\n'`,
 * `'\x7f'`, `'\u{1F600}'`) rather than a lifetime (`'a`, `'static`, `'_`) or loop label.
 */
function isRustCharLiteralStart(code: string, i: number): boolean {
  const next = code[i + 1];
  if (!next || next === "\n" || next === "\r") return false;
  if (next === "\\") {
    let j = i + 2;
    while (j < code.length && j < i + 12 && code[j] !== "\n" && code[j] !== "\r") {
      if (code[j] === "'") return true;
      j++;
    }
    return false;
  }
  return code[i + 2] === "'";
}

/**
 * Checks whether a `'` at index `i` in VHDL starts a 1-character literal (`'0'`, `'1'`, `'('`)
 * rather than an attribute tick (`clk'event`) or qualified expression (`std_logic_vector'(...)`).
 */
function isVhdlCharLiteralStart(code: string, i: number): boolean {
  const next = code[i + 1];
  if (!next || next === "\n" || next === "\r") return false;
  return code[i + 2] === "'";
}

/**
 * Checks whether a `'` at index `i` in C/C++/Java/Go/ASM starts a bounded character literal
 * (`'a'`, `'('`, `'\n'`, `'\x1b'`, `'ABCD'`), rejecting C++14 digit separators (`1'000'000`)
 * and stray apostrophes (e.g. `#warning don't` or unlabeled Verilog `32'd0`).
 */
function isCCharLiteralStart(code: string, i: number, allowDigitSep: boolean): boolean {
  if (
    allowDigitSep &&
    i > 0 &&
    i + 1 < code.length &&
    isWordOrHexChar(code[i - 1]) &&
    isWordOrHexChar(code[i + 1])
  ) {
    return false;
  }
  const next = code[i + 1];
  if (!next || next === "\n" || next === "\r" || next === "'") return false;
  // Escaped char literal (`'\n'`, `'\''`, `'\x7f'`, `'\u0041'`, `'\377'`)
  if (next === "\\") {
    let j = i + 2;
    while (j < code.length && j <= i + 13 && code[j] !== "\n" && code[j] !== "\r") {
      if (code[j] === "\\" && j + 1 < code.length) {
        j += 2;
        continue;
      }
      if (code[j] === "'") return true;
      j++;
    }
    return false;
  }
  // Single-character literal (`'a'`, `'('`, `' '`)
  if (code[i + 2] === "'") return true;
  // Multi-character C constant (`'ABCD'`, `'RIFF'`, up to 8 non-newline chars with matching closing `'`)
  for (let j = i + 2; j < code.length && j <= i + 9; j++) {
    const c = code[j];
    if (c === "\n" || c === "\r") return false;
    if (c === "'") return true;
  }
  return false;
}

function isAsmHashComment(code: string, i: number, seenNonWsOnLine: boolean): boolean {
  if (!seenNonWsOnLine) {
    const rest = code.slice(i + 1, Math.min(code.length, i + 24)).trimStart();
    return !/^(?:include|define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b/.test(
      rest
    );
  }
  const next = i + 1 < code.length ? code[i + 1] : "";
  return !next || next === " " || next === "\t" || next === "#" || next === "\r" || next === "\n";
}

function isSingleQuoteLiteralStart(
  code: string,
  i: number,
  profile: LexicalProfile
): boolean {
  switch (profile.singleQuoteMode) {
    case "none":
      return false;
    case "string":
      return true;
    case "rustChar":
      return isRustCharLiteralStart(code, i);
    case "vhdlChar":
      return isVhdlCharLiteralStart(code, i);
    case "cChar":
      return isCCharLiteralStart(code, i, profile.cppDigitSeparator);
  }
}

/**
 * Scans code in a single O(N) language-aware pass, skipping comments and string/char literals,
 * returning rainbow bracket colors and multi-line vertical scope guides.
 */
export function scanBracketGuides(code: string, lang?: string): BracketGuideAnalysis {
  const brackets: BracketToken[] = [];
  const byPos = new Map<number, BracketToken>();
  const scopes: ScopeGuide[] = [];
  if (!code) return { brackets, byPos, scopes };

  const profile = resolveLexicalProfile(lang);
  const lines = code.split("\n");
  const lineIndents = lines.map(visualIndentOfLine);

  interface StackItem {
    ch: string;
    tokenIdx: number;
    line: number;
    col: number;
    depth: number;
    pos: number;
  }

  const stack: StackItem[] = [];
  let line = 0;
  let col = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString: '"' | "'" | null = null;
  let escaped = false;
  let seenNonWsOnLine = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = i + 1 < code.length ? code[i + 1] : "";

    if (ch === "\n") {
      inLineComment = false;
      escaped = false;
      seenNonWsOnLine = false;
      // Single-line string literal without trailing backslash resets at newline
      if (inString && (i === 0 || code[i - 1] !== "\\")) {
        inString = null;
      }
      line++;
      col = 0;
      continue;
    }

    if (inLineComment) {
      col++;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
        col += 2;
      } else {
        col++;
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      col++;
      continue;
    }

    if (profile.cStyleComments && ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      col += 2;
      continue;
    }

    if (profile.cStyleComments && ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      col += 2;
      continue;
    }

    if (profile.dashComment && ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      col += 2;
      continue;
    }

    if (
      ch === ";" &&
      (profile.semicolonComment === "always" ||
        (profile.semicolonComment === "lineStart" && !seenNonWsOnLine))
    ) {
      inLineComment = true;
      col++;
      continue;
    }

    if (profile.atComment && ch === "@") {
      inLineComment = true;
      col++;
      continue;
    }

    if (
      ch === "#" &&
      (profile.hashComment === "always" ||
        (profile.hashComment === "asm" && isAsmHashComment(code, i, seenNonWsOnLine)))
    ) {
      inLineComment = true;
      col++;
      continue;
    }

    if (ch === '"') {
      inString = '"';
      escaped = false;
      seenNonWsOnLine = true;
      col++;
      continue;
    }

    if (ch === "'" && isSingleQuoteLiteralStart(code, i, profile)) {
      inString = "'";
      escaped = false;
      seenNonWsOnLine = true;
      col++;
      continue;
    }

    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      seenNonWsOnLine = true;
    }

    if (ch === "(" || ch === "{" || ch === "[") {
      const depth = stack.length % RAINBOW_LEVELS;
      const tok: BracketToken = { pos: i, line, col, ch, depth };
      const tokenIdx = brackets.length;
      brackets.push(tok);
      byPos.set(i, tok);
      stack.push({ ch, tokenIdx, line, col, depth, pos: i });
    } else if (ch === ")" || ch === "}" || ch === "]") {
      const expected = MATCH_OPEN[ch];
      let matchIdx = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].ch === expected) {
          matchIdx = s;
          break;
        }
      }
      if (matchIdx >= 0) {
        const opened = stack[matchIdx];
        stack.length = matchIdx;
        const openTok = brackets[opened.tokenIdx];
        openTok.matchPos = i;
        const closeTok: BracketToken = {
          pos: i,
          line,
          col,
          ch,
          depth: opened.depth,
          matchPos: opened.pos,
        };
        brackets.push(closeTok);
        byPos.set(i, closeTok);

        if (line > opened.line) {
          // Align vertical dashed guide cleanly to the opening/closing block indent column
          const startIndent = lineIndents[opened.line] ?? 0;
          const endIndent = lineIndents[line] ?? startIndent;
          const guideCol =
            ch === "}"
              ? Math.min(startIndent, endIndent)
              : startIndent;
          scopes.push({
            startLine: opened.line,
            endLine: line,
            guideCol,
            depth: opened.depth,
            openPos: opened.pos,
            closePos: i,
          });
        }
      } else {
        const unmatchedTok: BracketToken = {
          pos: i,
          line,
          col,
          ch,
          depth: 0,
          unmatched: true,
        };
        brackets.push(unmatchedTok);
        byPos.set(i, unmatchedTok);
      }
    }

    col++;
  }

  return { brackets, byPos, scopes };
}

/**
 * Returns true if `absPos` inside `code` falls within a language-appropriate comment
 * or string/char literal. Used to prevent bogus Ctrl+Hover jump underlines.
 */
export function isPosInCommentOrString(code: string, absPos: number, lang?: string): boolean {
  const limit = Math.min(absPos, code.length);
  const profile = resolveLexicalProfile(lang);
  let inLineComment = false;
  let inBlockComment = false;
  let inString: '"' | "'" | null = null;
  let escaped = false;
  let seenNonWsOnLine = false;

  for (let i = 0; i < limit; i++) {
    const ch = code[i];
    const next = i + 1 < code.length ? code[i + 1] : "";

    if (ch === "\n") {
      inLineComment = false;
      escaped = false;
      seenNonWsOnLine = false;
      if (inString && (i === 0 || code[i - 1] !== "\\")) {
        inString = null;
      }
      continue;
    }

    if (inLineComment) continue;

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === inString) {
        inString = null;
      }
      continue;
    }

    if (profile.cStyleComments && ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (profile.cStyleComments && ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    if (profile.dashComment && ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }

    if (
      ch === ";" &&
      (profile.semicolonComment === "always" ||
        (profile.semicolonComment === "lineStart" && !seenNonWsOnLine))
    ) {
      inLineComment = true;
      continue;
    }

    if (profile.atComment && ch === "@") {
      inLineComment = true;
      continue;
    }

    if (
      ch === "#" &&
      (profile.hashComment === "always" ||
        (profile.hashComment === "asm" && isAsmHashComment(code, i, seenNonWsOnLine)))
    ) {
      inLineComment = true;
      continue;
    }

    if (ch === '"') {
      inString = '"';
      escaped = false;
      seenNonWsOnLine = true;
      continue;
    }

    if (ch === "'" && isSingleQuoteLiteralStart(code, i, profile)) {
      inString = "'";
      escaped = false;
      seenNonWsOnLine = true;
      continue;
    }

    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      seenNonWsOnLine = true;
    }
  }

  return inLineComment || inBlockComment || inString !== null;
}

export interface LineGuideSpec {
  col: number;
  depth: number;
  active: boolean;
}

/**
 * Computes per-line vertical dashed guide specs for `lineIdx`, deduplicating columns
 * (innermost / active scope wins on the same column).
 */
export function getGuidesForLine(
  scopes: ScopeGuide[],
  lineIdx: number,
  activeScope: ScopeGuide | null
): LineGuideSpec[] {
  const byCol = new Map<number, LineGuideSpec>();
  for (const sc of scopes) {
    if (lineIdx <= sc.startLine || lineIdx >= sc.endLine) continue;
    const isActive = activeScope === sc;
    const prev = byCol.get(sc.guideCol);
    if (!prev || isActive) {
      byCol.set(sc.guideCol, {
        col: sc.guideCol,
        depth: sc.depth,
        active: isActive,
      });
    }
  }
  return Array.from(byCol.values()).sort((a, b) => a.col - b.col);
}

/**
 * Finds the innermost enclosing multi-line scope containing `cursorPos` / `cursorLine`
 * (including when the cursor sits directly on the opening `{` or closing `}` line).
 */
export function findActiveScope(
  scopes: ScopeGuide[],
  cursorPos: number,
  cursorLine: number
): ScopeGuide | null {
  let best: ScopeGuide | null = null;
  let bestSpan = Infinity;
  for (const sc of scopes) {
    const insideByPos = cursorPos >= sc.openPos && cursorPos <= sc.closePos + 1;
    const onBoundaryLine = cursorLine === sc.startLine || cursorLine === sc.endLine;
    if (insideByPos || (onBoundaryLine && cursorLine >= sc.startLine && cursorLine <= sc.endLine && cursorPos >= sc.openPos - 80 && cursorPos <= sc.closePos + 80)) {
      const span = sc.closePos - sc.openPos;
      if (span < bestSpan) {
        best = sc;
        bestSpan = span;
      }
    }
  }
  return best;
}

/**
 * Builds crisp CSS background-image/position/size rules for dashed 1px vertical scope lines
 * aligned cleanly to monospace columns (zero extra DOM nodes, zero cursor interference).
 * Uses CodeMirror's actual measured `charWidthPx` (`view.defaultCharacterWidth`) whenever
 * available so fonts whose CSS `1ch` differs from the rendered monospace advance (e.g. JetBrains
 * Mono in Chromium: `1ch = 7.25px` vs true advance `8.70px`) never drift left at deeper indents.
 */
export function buildDashedGuideStyle(
  guides: LineGuideSpec[],
  leftPadPx: number,
  charWidthPx?: number,
  maxHeightPx?: number
): { backgroundImage: string; backgroundPosition: string; backgroundSize: string; backgroundRepeat: string } | null {
  if (guides.length === 0) return null;
  const images: string[] = [];
  const positions: string[] = [];
  const sizes: string[] = [];
  const repeats: string[] = [];
  const hasMeasuredWidth = typeof charWidthPx === "number" && Number.isFinite(charWidthPx) && charWidthPx > 0;
  const heightSpec =
    typeof maxHeightPx === "number" && Number.isFinite(maxHeightPx) && maxHeightPx > 0
      ? `${Math.round(maxHeightPx)}px`
      : "100%";

  for (const g of guides) {
    const color = g.active
      ? `color-mix(in srgb, var(--emde-rb-${g.depth}) 58%, transparent)`
      : `var(--emde-guide-muted)`;
    images.push(`repeating-linear-gradient(to bottom, ${color} 0 3px, transparent 3px 6px)`);
    if (hasMeasuredWidth) {
      const xPx = (leftPadPx + (g.col + 0.35) * charWidthPx).toFixed(2);
      positions.push(`${xPx}px 0`);
    } else {
      positions.push(`calc(${leftPadPx}px + ${g.col}ch + 0.35ch) 0`);
    }
    sizes.push(`1px ${heightSpec}`);
    repeats.push(`no-repeat`);
  }

  return {
    backgroundImage: images.join(", "),
    backgroundPosition: positions.join(", "),
    backgroundSize: sizes.join(", "),
    backgroundRepeat: repeats.join(", "),
  };
}
