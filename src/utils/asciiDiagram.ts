/**
 * Deterministic detector & display-column metrics for AI-generated ASCII / Unicode character diagrams.
 *
 * Strictly scoped to plain-text / diagram fences (never matches programming languages like C, Rust,
 * Python, ASM, or JSON) so normal code blocks retain full JetBrains Mono ligatures, line numbers,
 * and 1.65 reading line-height.
 */

const DIAGRAM_LANGS = new Set([
  "",
  "text",
  "txt",
  "plain",
  "plaintext",
  "ascii",
  "diagram",
  "art",
  "tree",
  "box",
]);

const UNICODE_DIAGRAM_RE = /[\u2500-\u259F\u2571\u2572]/g;
const ASCII_BOX_BORDER_RE = /\+[-=]{2,}\+/;
const ASCII_PIPE_ROW_RE = /^\s*\|[^|\n]+\|\s*$/;
const ASCII_FLOW_RE = /(?:[-=]{3,}>|<[-=]{3,}|^\s*(?:[+|`\\]--|-->|<--))/;

export function isAsciiDiagramLang(lang: string): boolean {
  return DIAGRAM_LANGS.has(lang.trim().toLowerCase());
}

export function isAsciiDiagramBlock(lang: string, code: string): boolean {
  if (!isAsciiDiagramLang(lang)) return false;
  const trimmed = code.trim();
  if (!trimmed) return false;

  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) return false;

  // Signal A: Unicode Box-Drawing (U+2500..257F), Block Elements (U+2580..259F), or diagonals (╱╲)
  let unicodeLineHits = 0;
  let unicodeGlyphCount = 0;
  for (const line of lines) {
    const matches = line.match(UNICODE_DIAGRAM_RE);
    if (matches && matches.length > 0) {
      unicodeLineHits++;
      unicodeGlyphCount += matches.length;
    }
  }
  if (unicodeLineHits >= 2 && unicodeGlyphCount >= 4) {
    return true;
  }

  // Signal B: Classic pure-ASCII box / architecture / register diagrams (`+---+`, `|...|`, `--->`)
  let boxBorderLines = 0;
  let pipeRowLines = 0;
  let flowLines = 0;
  for (const line of lines) {
    if (ASCII_BOX_BORDER_RE.test(line)) boxBorderLines++;
    if (ASCII_PIPE_ROW_RE.test(line)) pipeRowLines++;
    if (ASCII_FLOW_RE.test(line)) flowLines++;
  }
  if (boxBorderLines >= 2) return true;
  if (boxBorderLines >= 1 && (pipeRowLines >= 1 || flowLines >= 1)) return true;
  if (pipeRowLines >= 2 && flowLines >= 1) return true;

  return false;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/**
 * Estimates maximum terminal display columns (CJK / Fullwidth = 2, ASCII / Box-Drawing = 1)
 * and total line count for deterministic Fit-to-Width sizing without layout thrashing.
 */
export function measureAsciiDiagramColumns(code: string): { maxCols: number; lineCount: number } {
  const lines = code.split(/\r?\n/);
  let maxCols = 0;
  for (const line of lines) {
    let cols = 0;
    for (const ch of line) {
      if (ch === "\t") {
        cols += 4 - (cols % 4);
      } else {
        const cp = ch.codePointAt(0) ?? 0;
        // Skip zero-width variation selectors & combining marks
        if (cp === 0xfe0e || cp === 0xfe0f || cp === 0x200d || (cp >= 0x0300 && cp <= 0x036f)) {
          continue;
        }
        cols += isWideCodePoint(cp) ? 2 : 1;
      }
    }
    if (cols > maxCols) maxCols = cols;
  }
  return { maxCols, lineCount: lines.length };
}

/**
 * Computes the exact font-size in pixels so a `maxCols`-wide diagram fits cleanly inside
 * `availWidthPx` using our 0.60em Maple Mono + centered 2:1 CJK monospace stack.
 */
export function computeAsciiDiagramFitFontSize(
  baseFontPx: number,
  availWidthPx: number,
  maxCols: number
): number {
  if (maxCols <= 0 || availWidthPx <= 0 || baseFontPx <= 0) return baseFontPx;
  const charRatio = 0.606; // 0.60em advance + small safety margin for subpixel rounding
  const idealPx = availWidthPx / (maxCols * charRatio);
  const clamped = Math.max(7.2, Math.min(baseFontPx, idealPx));
  return Math.round(clamped * 100) / 100;
}

export type AsciiDiagramSpanKind =
  | "cjk"
  | "blk-full"
  | "blk-dark"
  | "blk-mid"
  | "blk-track";

export interface AsciiDiagramSpan {
  /** 0-based UTF-16 start offset within the line */
  from: number;
  /** 0-based UTF-16 exclusive end offset within the line */
  to: number;
  kind: AsciiDiagramSpanKind;
}

const SPAN_CLASS_MAP: Record<AsciiDiagramSpanKind, string> = {
  cjk: "emde-dg-cjk",
  "blk-full": "emde-dg-blk-full",
  "blk-dark": "emde-dg-blk-dark",
  "blk-mid": "emde-dg-blk-mid",
  "blk-track": "emde-dg-blk-track",
};

export function asciiDiagramSpanClass(kind: AsciiDiagramSpanKind): string {
  return SPAN_CLASS_MAP[kind];
}

/**
 * Matches the exact `unicode-range` union of `"EMDE Diagram CJK"` and `"EMDE Diagram Punct"`
 * in `tokens.css` so every 96%-scaled wide glyph receives exact centered 2ch cell advance.
 */
function isCalibratedDiagramCjkCodeUnit(cu: number): boolean {
  return (
    (cu >= 0x2e80 && cu <= 0x2eff) ||
    (cu >= 0x2f00 && cu <= 0x2fdf) ||
    (cu >= 0x3000 && cu <= 0x303f) ||
    (cu >= 0x3040 && cu <= 0x30ff) ||
    (cu >= 0x3100 && cu <= 0x312f) ||
    (cu >= 0x3200 && cu <= 0x32ff) ||
    (cu >= 0x3400 && cu <= 0x4dbf) ||
    (cu >= 0x4e00 && cu <= 0x9fff) ||
    (cu >= 0xf900 && cu <= 0xfaff) ||
    (cu >= 0xfe30 && cu <= 0xfe4f) ||
    (cu >= 0xff00 && cu <= 0xffef)
  );
}

function classifyDiagramCodeUnit(cu: number): AsciiDiagramSpanKind | null {
  if (cu === 0x2588) return "blk-full"; // █
  if (cu === 0x2593) return "blk-dark"; // ▓
  if (cu === 0x2592) return "blk-mid"; // ▒
  if (cu === 0x2591) return "blk-track"; // ░
  if (cu >= 0x2e80 && isCalibratedDiagramCjkCodeUnit(cu)) return "cjk";
  return null;
}

/**
 * Single-pass O(N) line tokenizer for Character Diagram visual styling:
 * - Groups contiguous calibrated CJK/fullwidth runs (`.emde-dg-cjk`) for compact centered 2:1 spacing
 * - Groups contiguous block/shade bar runs (`█`/`▓`/`▒`/`░`) for seamless theme-aware rendering
 * Returns strictly non-overlapping spans sorted by `from`.
 */
export function scanAsciiDiagramLineSpans(line: string): AsciiDiagramSpan[] {
  const spans: AsciiDiagramSpan[] = [];
  const len = line.length;
  let i = 0;
  while (i < len) {
    const kind = classifyDiagramCodeUnit(line.charCodeAt(i));
    if (!kind) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < len && classifyDiagramCodeUnit(line.charCodeAt(j)) === kind) {
      j++;
    }
    spans.push({ from: i, to: j, kind });
    i = j;
  }
  return spans;
}
