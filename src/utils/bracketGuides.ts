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

/**
 * Scans code in a single O(N) pass, skipping comments and string/char literals,
 * returning rainbow bracket colors and multi-line vertical scope guides.
 */
export function scanBracketGuides(code: string): BracketGuideAnalysis {
  const brackets: BracketToken[] = [];
  const byPos = new Map<number, BracketToken>();
  const scopes: ScopeGuide[] = [];
  if (!code) return { brackets, byPos, scopes };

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

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = i + 1 < code.length ? code[i + 1] : "";

    if (ch === "\n") {
      inLineComment = false;
      escaped = false;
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

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      col += 2;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      col += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = ch;
      escaped = false;
      col++;
      continue;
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

  // Mark any unclosed openers on the stack as unmatched only if clearly mismatched?
  // Note: truncated code snippets in docs frequently omit a closing brace; keep calm level color.

  return { brackets, byPos, scopes };
}

/**
 * Returns true if `absPos` inside `code` falls within a comment (`//`, `/* ... *\/`,
 * plus `;`, `@`, and non-preproc `#` in ASM / `;` in Linker Scripts)
 * or string/char literal (`"..."`, `'...'`). Used to prevent bogus Ctrl+Hover jump underlines.
 */
export function isPosInCommentOrString(code: string, absPos: number, lang?: string): boolean {
  const limit = Math.min(absPos, code.length);
  const asmMode = lang ? isAsmLang(lang) : false;
  const ldMode = lang ? isLinkerLang(lang) : false;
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

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    if ((asmMode || (ldMode && !seenNonWsOnLine)) && ch === ";") {
      inLineComment = true;
      continue;
    }

    if (asmMode && ch === "@") {
      inLineComment = true;
      continue;
    }

    if (asmMode && ch === "#") {
      if (!seenNonWsOnLine) {
        const rest = code.slice(i + 1, Math.min(code.length, i + 24)).trimStart();
        if (!/^(?:include|define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b/.test(rest)) {
          inLineComment = true;
          continue;
        }
      } else if (!next || next === " " || next === "\t" || next === "#" || next === "\r" || next === "\n") {
        inLineComment = true;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      inString = ch;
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
 * aligned cleanly to monospace `ch` columns (zero extra DOM nodes, zero cursor interference).
 */
export function buildDashedGuideStyle(
  guides: LineGuideSpec[],
  leftPadPx: number
): { backgroundImage: string; backgroundPosition: string; backgroundSize: string; backgroundRepeat: string } | null {
  if (guides.length === 0) return null;
  const images: string[] = [];
  const positions: string[] = [];
  const sizes: string[] = [];
  const repeats: string[] = [];

  for (const g of guides) {
    const color = g.active
      ? `color-mix(in srgb, var(--emde-rb-${g.depth}) 58%, transparent)`
      : `var(--emde-guide-muted)`;
    images.push(`repeating-linear-gradient(to bottom, ${color} 0 3px, transparent 3px 6px)`);
    positions.push(`calc(${leftPadPx}px + ${g.col}ch + 0.35ch) 0`);
    sizes.push(`1px 100%`);
    repeats.push(`no-repeat`);
  }

  return {
    backgroundImage: images.join(", "),
    backgroundPosition: positions.join(", "),
    backgroundSize: sizes.join(", "),
    backgroundRepeat: repeats.join(", "),
  };
}
