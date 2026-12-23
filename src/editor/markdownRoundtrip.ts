import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { Fragment, Mark, Node as PMNode } from "prosemirror-model";
import { emdeSchema, normalizeCalloutKind, type CalloutKind } from "./schema";

const md = new MarkdownIt({
  html: true,
  linkify: false,
  typographer: false,
});

/**
 * First-class `markdown-it` block math rule (`$$ ... $$` single-line or multi-line).
 * Handles display math both at top-level and inside nested containers (lists, blockquotes, callouts)
 * without ever letting markdown-it unescape `\_`, `\\`, or italicize `_a...b_`.
 */
md.block.ruler.before(
  "fence",
  "emde_math_block",
  (state, startLine, endLine, silent) => {
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const maxPos = state.eMarks[startLine];
    if (startPos + 2 > maxPos) return false;
    if (state.src.charCodeAt(startPos) !== 0x24 || state.src.charCodeAt(startPos + 1) !== 0x24) {
      return false;
    }

    const firstLine = state.src.slice(startPos, maxPos);
    const trimmed = firstLine.trim();

    // Case 1: single-line `$$ <latex> $$`
    if (trimmed.length > 4 && trimmed.endsWith("$$")) {
      const inner = trimmed.slice(2, -2);
      if (inner.trim().length > 0 && !/(?<!\\)\$\$/.test(inner)) {
        if (silent) return true;
        const token = state.push("math_block", "div", 0);
        token.block = true;
        token.markup = "$$";
        token.content = inner.trim();
        token.map = [startLine, startLine + 1];
        state.line = startLine + 1;
        return true;
      }
    }

    // Case 2: multi-line `$$\n...\n$$` (allowing optional text on opening/closing lines)
    const firstRest = firstLine.slice(2);
    let nextLine = startLine + 1;
    let closingLine = -1;
    let closingBefore = "";
    while (nextLine < endLine) {
      const pos = state.bMarks[nextLine] + state.tShift[nextLine];
      const max = state.eMarks[nextLine];
      const lineText = state.src.slice(pos, max);
      const lineTrimmed = lineText.trim();
      if (lineTrimmed === "$$") {
        closingLine = nextLine;
        break;
      }
      if (lineTrimmed.endsWith("$$") && !lineTrimmed.endsWith("\\$$")) {
        closingLine = nextLine;
        closingBefore = lineTrimmed.slice(0, -2);
        break;
      }
      nextLine++;
    }
    if (closingLine < 0) return false;
    if (silent) return true;

    const bodyParts: string[] = [];
    if (firstRest.trim().length > 0) bodyParts.push(firstRest.trim());
    for (let ln = startLine + 1; ln < closingLine; ln++) {
      const pos = state.bMarks[ln] + Math.min(state.tShift[ln], state.blkIndent);
      const max = state.eMarks[ln];
      bodyParts.push(state.src.slice(pos, max));
    }
    if (closingBefore.trim().length > 0) bodyParts.push(closingBefore.trim());

    const token = state.push("math_block", "div", 0);
    token.block = true;
    token.markup = "$$";
    token.content = bodyParts.join("\n").trim();
    token.map = [startLine, closingLine + 1];
    state.line = closingLine + 1;
    return true;
  },
  { alt: ["paragraph", "reference", "blockquote", "list"] }
);

/**
 * First-class `markdown-it` block HTML comment rule (`<!-- ... -->`, including `<!-- emde:src=... -->`).
 * Runs inside the single unified `md.parse()` pass so CommonMark reference links (`[ref]: url`)
 * resolve cleanly across comments and math blocks without pre-splitting the document.
 */
md.block.ruler.before(
  "html_block",
  "emde_html_comment",
  (state, startLine, endLine, silent) => {
    const startPos = state.bMarks[startLine] + state.tShift[startLine];
    const maxPos = state.eMarks[startLine];
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const firstLine = state.src.slice(startPos, maxPos);
    if (!firstLine.startsWith("<!--")) return false;

    let closeLine = -1;
    for (let ln = startLine; ln < endLine; ln++) {
      const pos = state.bMarks[ln] + state.tShift[ln];
      const max = state.eMarks[ln];
      const lineStr = state.src.slice(pos, max);
      const endIdx = lineStr.indexOf("-->");
      if (endIdx >= 0) {
        // Require standalone comment block (only optional trailing whitespace after `-->`)
        if (lineStr.slice(endIdx + 3).trim().length > 0) {
          return false;
        }
        closeLine = ln;
        break;
      }
    }
    if (closeLine < 0) return false;
    if (silent) return true;

    const lines: string[] = [];
    for (let ln = startLine; ln <= closeLine; ln++) {
      const pos = state.bMarks[ln] + Math.min(state.tShift[ln], state.blkIndent);
      lines.push(state.src.slice(pos, state.eMarks[ln]));
    }
    const token = state.push("emde_html_comment", "", 0);
    token.block = true;
    token.content = lines.join("\n").trim();
    token.map = [startLine, closeLine + 1];
    state.line = closeLine + 1;
    return true;
  },
  { alt: ["paragraph", "reference", "blockquote", "list"] }
);

function isEscapedAt(src: string, idx: number): boolean {
  let slashes = 0;
  for (let i = idx - 1; i >= 0 && src.charCodeAt(i) === 0x5c /* \ */; i--) {
    slashes++;
  }
  return (slashes & 1) === 1;
}

/**
 * First-class `markdown-it` inline math rule (`$...$` and inline `$$...$$`).
 * Registered BEFORE `escape` and `emphasis` so LaTeX escapes (`\_`, `\\`, `\{`) and
 * subscripts/stars (`x_a + x_b`, `a * b * c`) are preserved verbatim for KaTeX.
 */
md.inline.ruler.before("escape", "emde_math_inline", (state, silent) => {
  const src = state.src;
  const start = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(start) !== 0x24 /* $ */) return false;
  if (isEscapedAt(src, start)) return false;

  // Inline `$$ ... $$`
  if (start + 1 < max && src.charCodeAt(start + 1) === 0x24) {
    let pos = start + 2;
    while (pos + 1 < max) {
      if (src.charCodeAt(pos) === 0x5c /* \ */) {
        pos += 2;
        continue;
      }
      if (src.charCodeAt(pos) === 0x24 && src.charCodeAt(pos + 1) === 0x24) {
        const inner = src.slice(start + 2, pos).trim();
        if (!inner) return false;
        if (!silent) {
          const tok = state.push("math_inline", "span", 0);
          tok.markup = "$$";
          tok.content = inner;
        }
        state.pos = pos + 2;
        return true;
      }
      pos++;
    }
    return false;
  }

  // Single-dollar inline `$...$`
  if (start + 1 >= max) return false;
  let pos = start + 1;
  while (pos < max) {
    const ch = src.charCodeAt(pos);
    if (ch === 0x5c /* \ */) {
      pos += 2;
      continue;
    }
    if (ch === 0x0a /* \n */) {
      return false;
    }
    if (ch === 0x24 /* $ */) {
      // Do not treat `$$` as a closing single `$`
      if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) {
        return false;
      }
      const rawInner = src.slice(start + 1, pos);
      const trimmed = rawInner.trim();
      if (!trimmed) return false;

      // Reject prose currency pairs like `$5 and $10` (closing `$` followed by digit)
      const afterClose = pos + 1 < max ? src.charCodeAt(pos + 1) : 0;
      if (afterClose >= 0x30 && afterClose <= 0x39) {
        return false;
      }

      const openSpace = rawInner.charCodeAt(0) === 0x20 || rawInner.charCodeAt(0) === 0x09;
      const closeSpace =
        rawInner.charCodeAt(rawInner.length - 1) === 0x20 ||
        rawInner.charCodeAt(rawInner.length - 1) === 0x09;
      if (openSpace || closeSpace) {
        // Tolerate Typora/LaTeX spaced `$ \text{...} = ... $` ONLY when balanced spaces wrap clear math syntax
        const looksLikeMath = /\\[a-zA-Z]+|[=^_{}]|\\[\\,;:!]/.test(trimmed);
        if (!(openSpace && closeSpace && looksLikeMath)) {
          return false;
        }
      }

      if (!silent) {
        const tok = state.push("math_inline", "span", 0);
        tok.markup = "$";
        tok.content = trimmed;
      }
      state.pos = pos + 1;
      return true;
    }
    pos++;
  }
  return false;
});

/**
 * First-class `markdown-it` inline delimiter plugin for `==highlight==` (`mark_open` / `mark_close`).
 * Runs through markdown-it's native delimiter matcher so `==\`code\` (40s)==` and `==**bold**==`
 * nest cleanly, while rejecting spaced C equality (`a == 0 && b == 1`) and `====`.
 */
md.inline.ruler.before("emphasis", "emde_mark", (state, silent) => {
  const start = state.pos;
  const max = state.posMax;
  if (state.src.charCodeAt(start) !== 0x3d /* = */) return false;
  if (silent) return false;

  let pos = start;
  while (pos < max && state.src.charCodeAt(pos) === 0x3d) pos++;
  const len = pos - start;
  if (len !== 2) return false;

  const prevChar = start > 0 ? state.src.charAt(start - 1) : "";
  const nextChar = pos < max ? state.src.charAt(pos) : "";
  const isSpace = (ch: string) => !ch || /\s/.test(ch);
  const canOpen = !isSpace(nextChar) && nextChar !== "=";
  const canClose = !isSpace(prevChar) && prevChar !== "=";
  if (!canOpen && !canClose) return false;

  const token = state.push("text", "", 0);
  token.content = "==";
  state.delimiters.push({
    marker: 0x3d,
    length: 2,
    token: state.tokens.length - 1,
    end: -1,
    open: canOpen,
    close: canClose,
  });
  state.pos = pos;
  return true;
});

md.inline.ruler2.before("emphasis", "emde_mark", (state) => {
  const delimiters = state.delimiters;
  for (let i = 0; i < delimiters.length; i++) {
    const startDelim = delimiters[i];
    if (startDelim.marker !== 0x3d || startDelim.end === -1) continue;
    const endDelim = delimiters[startDelim.end];
    const startTok = state.tokens[startDelim.token];
    const endTok = state.tokens[endDelim.token];
    startTok.type = "mark_open";
    startTok.tag = "mark";
    startTok.nesting = 1;
    startTok.markup = "==";
    startTok.content = "";

    endTok.type = "mark_close";
    endTok.tag = "mark";
    endTok.nesting = -1;
    endTok.markup = "==";
    endTok.content = "";
  }
  return true;
});

/**
 * First-class `markdown-it` inline rules for Typora / Pandoc superscript (`^text^`) and
 * subscript (`~text~`). Rejects unescaped internal whitespace so prose ranges (`0x6000 ~ 0x7FFF`)
 * and bitwise XOR expressions (`a ^ b ^ c`) remain untouched, and strictly rejects `~~` so GFM
 * strikethrough (`~~strike~~`) is never disrupted.
 */
function registerPairedScriptRule(
  ruleName: string,
  markerCode: number,
  openType: "sup_open" | "sub_open",
  closeType: "sup_close" | "sub_close",
  tag: "sup" | "sub"
) {
  md.inline.ruler.after("emphasis", ruleName, (state, silent) => {
    const src = state.src;
    const start = state.pos;
    const max = state.posMax;
    if (src.charCodeAt(start) !== markerCode) return false;
    if (isEscapedAt(src, start)) return false;
    // Reject doubled markers (`^^` or `~~` strikethrough)
    if (start > 0 && src.charCodeAt(start - 1) === markerCode) return false;
    if (start + 1 >= max || src.charCodeAt(start + 1) === markerCode) return false;

    let pos = start + 1;
    let found = -1;
    while (pos < max) {
      const ch = src.charCodeAt(pos);
      if (ch === 0x5c /* \ */) {
        pos += 2;
        continue;
      }
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        return false;
      }
      if (ch === markerCode) {
        // Reject closing into a doubled marker (`~~` or `^^`)
        if (pos + 1 < max && src.charCodeAt(pos + 1) === markerCode) {
          return false;
        }
        found = pos;
        break;
      }
      pos++;
    }
    if (found <= start + 1) return false;

    const rawInner = src.slice(start + 1, found);
    const unescaped = rawInner.replace(/\\([\\^~ ])/g, "$1");
    if (!unescaped) return false;

    if (!silent) {
      const openTok = state.push(openType, tag, 1);
      openTok.markup = String.fromCharCode(markerCode);
      const textTok = state.push("text", "", 0);
      textTok.content = unescaped;
      const closeTok = state.push(closeType, tag, -1);
      closeTok.markup = String.fromCharCode(markerCode);
    }
    state.pos = found + 1;
    return true;
  });
}

registerPairedScriptRule("emde_sup", 0x5e /* ^ */, "sup_open", "sup_close", "sup");
registerPairedScriptRule("emde_sub", 0x7e /* ~ */, "sub_open", "sub_close", "sub");

export interface RoundtripContext {
  eol: "\r\n" | "\n";
  trailingNewline: boolean;
  referenceDefs?: string[];
}

/**
 * Deterministic lightweight hash for a serialized node fingerprint so untouched top-level
 * blocks can emit their exact original raw Markdown slice verbatim on save.
 */
export function computeNodeFingerprint(node: PMNode): string {
  return fingerprint(node, serializeBlockFresh(node));
}

export interface SourceLineRange {
  /** 1-based inclusive start line in the Markdown source passed to `parseMarkdownToDoc`. */
  startLine: number;
  /** 1-based inclusive end line in the Markdown source passed to `parseMarkdownToDoc`. */
  endLine: number;
  /** For `code_block`, the 1-based source line corresponding to line 1 inside the code content. */
  contentStartLine?: number;
}

// Persistent PM nodes survive unrelated edits; keep rawSource & line ranges OUT of PM node attrs
// so 200-step undo history never clones megabytes of raw Markdown strings or metadata.
const blockSources = new WeakMap<PMNode, string>();
const nodeLineRanges = new WeakMap<PMNode, SourceLineRange>();

export function getNodeLineRange(node: PMNode): SourceLineRange | undefined {
  return nodeLineRanges.get(node);
}

function attachLineRange(node: PMNode, range: SourceLineRange | null): PMNode {
  if (range) {
    nodeLineRanges.set(node, range);
  }
  return node;
}

function mapToLineRange(
  map: [number, number] | null,
  lineOffset: number,
  segLines: string[]
): SourceLineRange | null {
  if (!map) return null;
  const [start, end] = map;
  if (start < 0 || start >= segLines.length) return null;
  let actualEnd = Math.min(end, segLines.length);
  while (actualEnd > start + 1 && segLines[actualEnd - 1].trim() === "") {
    actualEnd--;
  }
  if (actualEnd <= start) actualEnd = start + 1;
  return {
    startLine: lineOffset + start + 1,
    endLine: lineOffset + actualEnd,
  };
}
const MAX_RAW_ORIGIN_ENTRIES = 20_000;
let nextRawOriginId = 1;
const rawOriginRegistry = new Map<number, { rawSource: string; rawHash: string }>();

function registerRawOrigin(rawSource: string, rawHash: string): number {
  const id = nextRawOriginId++;
  if (rawOriginRegistry.size >= MAX_RAW_ORIGIN_ENTRIES) {
    const oldest = rawOriginRegistry.keys().next().value;
    if (oldest !== undefined) rawOriginRegistry.delete(oldest);
  }
  rawOriginRegistry.set(id, { rawSource, rawHash });
  return id;
}

function fingerprint(node: PMNode, serialized: string): string {
  let h = 2166136261;
  for (let i = 0; i < serialized.length; i++) {
    h ^= serialized.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${node.type.name}:${(h >>> 0).toString(16)}:${serialized.length}`;
}

function attachRoundtripMeta(node: PMNode, rawSource: string | null, skipHash = false): PMNode {
  if (!rawSource || !("rawId" in node.type.spec.attrs!)) {
    return node;
  }
  if (skipHash) {
    blockSources.set(node, rawSource);
    return node;
  }
  const rawHash = computeNodeFingerprint(node);
  const rawId = registerRawOrigin(rawSource, rawHash);
  const tagged = node.type.create(
    {
      ...node.attrs,
      rawId,
    },
    node.content,
    node.marks
  );
  blockSources.set(tagged, rawSource);
  const existingRange = nodeLineRanges.get(node);
  if (existingRange) nodeLineRanges.set(tagged, existingRange);
  return tagged;
}

/**
 * Parse a Markdown string into a ProseMirror doc in a single unified `markdown-it` pass while
 * anchoring each top-level block to its exact raw source slice (preserving YAML Frontmatter,
 * HTML comments, `#fragment` links, cross-block reference links, math blocks, and sidecar diagrams).
 */
export function parseMarkdownToDoc(
  markdown: string,
  opts?: { readOnly?: boolean }
): {
  doc: PMNode;
  ctx: RoundtripContext;
} {
  const skipHash = Boolean(opts?.readOnly);
  const eol: "\r\n" | "\n" = markdown.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = markdown.endsWith("\n");
  const normalized = markdown.replace(/\r\n/g, "\n");
  const allLines = normalized.split("\n");
  const topBlocks: PMNode[] = [];

  let bodyStartLine = 0;

  // 1. Preserve YAML Frontmatter at line 0
  if (allLines[0] === "---") {
    let endIdx = -1;
    for (let i = 1; i < allLines.length; i++) {
      if (allLines[i] === "---" || allLines[i] === "...") {
        endIdx = i;
        break;
      }
    }
    if (endIdx > 0) {
      const rawFm = allLines.slice(0, endIdx + 1).join("\n");
      const inner = allLines.slice(1, endIdx).join("\n");
      const fmNode = attachRoundtripMeta(
        emdeSchema.nodes.frontmatter.create({ content: inner }),
        rawFm,
        skipHash
      );
      attachLineRange(fmNode, { startLine: 1, endLine: endIdx + 1 });
      topBlocks.push(fmNode);
      bodyStartLine = endIdx + 1;
      while (bodyStartLine < allLines.length && allLines[bodyStartLine].trim() === "") {
        bodyStartLine++;
      }
    }
  }

  // 2. Single-pass `markdown-it` parse over the entire document body (preserves cross-block `[ref]: url` definitions)
  const bodyLines = allLines.slice(bodyStartLine);
  const bodyText = bodyLines.join("\n");
  let referenceDefs: string[] | undefined;

  if (bodyText.trim().length > 0) {
    const env: { references?: Record<string, unknown> } = {};
    const tokens = md.parse(bodyText, env);
    const nodes = tokensToBlocks(tokens, bodyLines, true, skipHash, bodyStartLine);
    topBlocks.push(...nodes);

    if (env.references && Object.keys(env.references).length > 0) {
      const covered = new Uint8Array(bodyLines.length);
      for (const tok of tokens) {
        if (tok.level === 0 && tok.map) {
          const start = Math.max(0, tok.map[0]);
          const end = Math.min(bodyLines.length, tok.map[1]);
          covered.fill(1, start, end);
        }
      }
      const defs: string[] = [];
      let lineIdx = 0;
      while (lineIdx < bodyLines.length) {
        if (covered[lineIdx] || bodyLines[lineIdx].trim() === "") {
          lineIdx++;
          continue;
        }
        const chunk: string[] = [];
        while (lineIdx < bodyLines.length && !covered[lineIdx] && bodyLines[lineIdx].trim() !== "") {
          chunk.push(bodyLines[lineIdx]);
          lineIdx++;
        }
        if (chunk.length > 0) {
          defs.push(chunk.join("\n"));
        }
      }
      if (defs.length > 0) referenceDefs = defs;
    }
  }

  if (topBlocks.length === 0) {
    topBlocks.push(attachLineRange(emdeSchema.nodes.paragraph.create(), { startLine: 1, endLine: 1 }));
  }

  return {
    doc: emdeSchema.nodes.doc.create(null, Fragment.fromArray(topBlocks)),
    ctx: referenceDefs ? { eol, trailingNewline, referenceDefs } : { eol, trailingNewline },
  };
}

function sliceLines(lines: string[], map: [number, number] | null): string | null {
  if (!map) return null;
  const [start, end] = map;
  if (start < 0 || end <= start || start >= lines.length) return null;
  // Trim trailing blank lines inside the slice so block separator stays clean
  let actualEnd = Math.min(end, lines.length);
  while (actualEnd > start + 1 && lines[actualEnd - 1].trim() === "") {
    actualEnd--;
  }
  return lines.slice(start, actualEnd).join("\n");
}

function tokensToBlocks(
  tokens: Token[],
  segLines: string[],
  isTopLevel: boolean,
  skipHash = false,
  lineOffset = 0
): PMNode[] {
  const result: PMNode[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok.type === "heading_open") {
      const level = Number(tok.tag.slice(1)) || 1;
      const inlineTok = tokens[i + 1];
      const inlineContent = inlineTok ? parseInlineTokens(inlineTok.children || []) : [];
      let node = emdeSchema.nodes.heading.create({ level }, inlineContent);
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      attachLineRange(node, mapToLineRange(tok.map, lineOffset, segLines));
      result.push(node);
      i += 3;
      continue;
    }

    if (tok.type === "paragraph_open") {
      const inlineTok = tokens[i + 1];
      const rawSlice = isTopLevel ? sliceLines(segLines, tok.map) : null;
      const paraRange = mapToLineRange(tok.map, lineOffset, segLines);

      // Check if this paragraph is purely a sidecar diagram image `![alt](path.png#emde=foo.emde.html)`
      const inlineChildren = inlineTok?.children || [];
      const diagramMatch = tryExtractDiagramEmbed(inlineChildren);
      if (isTopLevel && diagramMatch) {
        let node = emdeSchema.nodes.diagram_embed.create(diagramMatch);
        node = attachRoundtripMeta(node, rawSlice, skipHash);
        attachLineRange(node, paraRange);
        result.push(node);
        i += 3;
        continue;
      }

      // Standalone paragraph containing solely `$$ ... $$` upgrades cleanly to `math_block`
      if (
        inlineChildren.length === 1 &&
        inlineChildren[0].type === "math_inline" &&
        inlineChildren[0].markup === "$$"
      ) {
        let node = emdeSchema.nodes.math_block.create({ latex: inlineChildren[0].content });
        if (isTopLevel) node = attachRoundtripMeta(node, rawSlice, skipHash);
        attachLineRange(node, paraRange);
        result.push(node);
        i += 3;
        continue;
      }

      const inlineContent = inlineTok ? parseInlineTokens(inlineChildren) : [];
      let node = emdeSchema.nodes.paragraph.create(null, inlineContent);
      if (isTopLevel) node = attachRoundtripMeta(node, rawSlice, skipHash);
      attachLineRange(node, paraRange);
      result.push(node);
      i += 3;
      continue;
    }

    if (tok.type === "math_block") {
      let node = emdeSchema.nodes.math_block.create({ latex: tok.content });
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      attachLineRange(node, mapToLineRange(tok.map, lineOffset, segLines));
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "fence" || tok.type === "code_block") {
      const info = (tok.info || "").trim();
      const language = (info.split(/\s+/)[0] || "").toLowerCase();
      const live = /\blive\b/.test(info);
      const fence = tok.markup && tok.markup.startsWith("~") ? "~~~" : "```";
      const codeText = tok.content.endsWith("\n") ? tok.content.slice(0, -1) : tok.content;
      const textNode = codeText ? emdeSchema.text(codeText) : null;
      let node = emdeSchema.nodes.code_block.create(
        { language, info, fence, live },
        textNode ? [textNode] : []
      );
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      const codeRange = mapToLineRange(tok.map, lineOffset, segLines);
      if (codeRange) {
        codeRange.contentStartLine =
          tok.type === "fence" ? codeRange.startLine + 1 : codeRange.startLine;
      }
      attachLineRange(node, codeRange);
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "hr") {
      let node = emdeSchema.nodes.horizontal_rule.create();
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      attachLineRange(node, mapToLineRange(tok.map, lineOffset, segLines));
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "emde_html_comment" || tok.type === "html_block") {
      const raw = (isTopLevel ? sliceLines(segLines, tok.map) : null) ?? tok.content.trimEnd();
      let node = emdeSchema.nodes.html_comment.create({ content: raw.trim() });
      if (isTopLevel) node = attachRoundtripMeta(node, raw, skipHash);
      attachLineRange(node, mapToLineRange(tok.map, lineOffset, segLines));
      result.push(node);
      i += 1;
      continue;
    }

    if (tok.type === "blockquote_open") {
      const closeIdx = findClosingIndex(tokens, i, "blockquote_open", "blockquote_close");
      const rawInner = tokensToBlocks(
        tokens.slice(i + 1, closeIdx),
        segLines,
        false,
        skipHash,
        lineOffset
      );
      const { callout, blocks } = extractCalloutFromBlocks(rawInner);
      let node = emdeSchema.nodes.blockquote.create(
        { callout },
        blocks.length ? blocks : [emdeSchema.nodes.paragraph.create()]
      );
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      attachLineRange(node, mapToLineRange(tok.map, lineOffset, segLines));
      result.push(node);
      i = closeIdx + 1;
      continue;
    }

    if (tok.type === "bullet_list_open" || tok.type === "ordered_list_open") {
      const closeType =
        tok.type === "bullet_list_open" ? "bullet_list_close" : "ordered_list_close";
      const closeIdx = findClosingIndex(tokens, i, tok.type, closeType);
      const listItems = parseListItems(
        tokens.slice(i + 1, closeIdx),
        segLines,
        skipHash,
        lineOffset
      );
      let node: PMNode;
      if (tok.type === "bullet_list_open") {
        const marker = tok.markup || "-";
        node = emdeSchema.nodes.bullet_list.create({ marker }, listItems);
      } else {
        const startAttr = tok.attrGet("start");
        const order = startAttr ? Number(startAttr) : 1;
        node = emdeSchema.nodes.ordered_list.create({ order }, listItems);
      }
      if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
      attachLineRange(node, mapToLineRange(tok.map, lineOffset, segLines));
      result.push(node);
      i = closeIdx + 1;
      continue;
    }

    if (tok.type === "table_open") {
      const closeIdx = findClosingIndex(tokens, i, "table_open", "table_close");
      const tableRange = mapToLineRange(tok.map, lineOffset, segLines);
      const rows = parseTableRows(
        tokens.slice(i + 1, closeIdx),
        segLines,
        lineOffset,
        tableRange?.startLine
      );
      if (rows.length > 0) {
        let node = emdeSchema.nodes.table.create(null, rows);
        if (isTopLevel) node = attachRoundtripMeta(node, sliceLines(segLines, tok.map), skipHash);
        attachLineRange(node, tableRange);
        result.push(node);
      }
      i = closeIdx + 1;
      continue;
    }

    i += 1;
  }

  return result;
}

function tryExtractDiagramEmbed(
  children: Token[]
): { alt: string; src: string; emdeFile: string } | null {
  if (children.length !== 1 || children[0].type !== "image") return null;
  const img = children[0];
  const src = img.attrGet("src") || "";
  const match = src.match(/#emde=([^&#\s]+)$/);
  if (!match) return null;
  return {
    alt: img.content || "",
    src,
    emdeFile: match[1],
  };
}

function findClosingIndex(
  tokens: Token[],
  openIdx: number,
  openType: string,
  closeType: string
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].type === openType) depth++;
    else if (tokens[i].type === closeType) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function parseListItems(
  tokens: Token[],
  segLines: string[],
  skipHash = false,
  lineOffset = 0
): PMNode[] {
  const items: PMNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].type === "list_item_open") {
      const itemRange = mapToLineRange(tokens[i].map, lineOffset, segLines);
      const closeIdx = findClosingIndex(tokens, i, "list_item_open", "list_item_close");
      const inner = tokensToBlocks(
        tokens.slice(i + 1, closeIdx),
        segLines,
        false,
        skipHash,
        lineOffset
      );
      let checked: boolean | null = null;

      // Detect GFM task item `[ ] ` or `[x] ` at beginning of first paragraph
      if (inner.length > 0 && inner[0].type === emdeSchema.nodes.paragraph) {
        const firstPara = inner[0];
        const text = firstPara.textContent;
        const m = text.match(/^\[([ xX])\]\s+/);
        if (m) {
          checked = m[1].toLowerCase() === "x";
          // Strip the leading `[x] ` prefix from first text child
          const stripped = stripLeadingCharsFromParagraph(firstPara, m[0].length);
          const origRange = nodeLineRanges.get(firstPara);
          if (origRange) attachLineRange(stripped, origRange);
          inner[0] = stripped;
        }
      }

      const content =
        inner.length > 0 && inner[0].type === emdeSchema.nodes.paragraph
          ? inner
          : [
              attachLineRange(
                emdeSchema.nodes.paragraph.create(),
                itemRange ? { startLine: itemRange.startLine, endLine: itemRange.startLine } : null
              ),
              ...inner,
            ];
      if (!nodeLineRanges.get(content[0]) && itemRange) {
        attachLineRange(content[0], { startLine: itemRange.startLine, endLine: itemRange.startLine });
      }
      const itemNode = emdeSchema.nodes.list_item.create({ checked }, content);
      attachLineRange(itemNode, itemRange);
      items.push(itemNode);
      i = closeIdx + 1;
    } else {
      i++;
    }
  }
  return items;
}

const CALLOUT_PREFIX_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i;

function extractCalloutFromBlocks(blocks: PMNode[]): {
  callout: CalloutKind | null;
  blocks: PMNode[];
} {
  if (blocks.length === 0 || blocks[0].type !== emdeSchema.nodes.paragraph) {
    return { callout: null, blocks };
  }
  const firstPara = blocks[0];
  const firstChild = firstPara.firstChild;
  if (!firstChild || !firstChild.isText || !firstChild.text || firstChild.marks.length > 0) {
    return { callout: null, blocks };
  }
  const m = firstChild.text.match(CALLOUT_PREFIX_RE);
  if (!m) {
    return { callout: null, blocks };
  }
  const callout = normalizeCalloutKind(m[1]);
  if (!callout) {
    return { callout: null, blocks };
  }
  const stripped = stripLeadingCharsFromParagraph(firstPara, m[0].length);
  const firstRange = nodeLineRanges.get(firstPara);
  if (firstRange) {
    const startShift = m[0].includes("\n") ? 1 : 0;
    attachLineRange(stripped, {
      startLine: Math.min(firstRange.endLine, firstRange.startLine + startShift),
      endLine: firstRange.endLine,
    });
  }
  const rest = blocks.slice(1);
  if (stripped.content.size === 0 && rest.length > 0) {
    return { callout, blocks: rest };
  }
  return { callout, blocks: [stripped, ...rest] };
}

function stripLeadingCharsFromParagraph(para: PMNode, count: number): PMNode {
  let remaining = count;
  const newChildren: PMNode[] = [];
  para.forEach((child) => {
    if (remaining <= 0) {
      newChildren.push(child);
      return;
    }
    if (child.isText && child.text) {
      if (child.text.length <= remaining) {
        remaining -= child.text.length;
      } else {
        newChildren.push(emdeSchema.text(child.text.slice(remaining), child.marks));
        remaining = 0;
      }
    } else {
      newChildren.push(child);
    }
  });
  return emdeSchema.nodes.paragraph.create(para.attrs, newChildren);
}

function parseTableRows(
  tokens: Token[],
  segLines: string[],
  lineOffset = 0,
  tableStartLine?: number
): PMNode[] {
  const rows: PMNode[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].type === "tr_open") {
      const rowTok = tokens[i];
      const closeIdx = findClosingIndex(tokens, i, "tr_open", "tr_close");
      const cells: PMNode[] = [];
      let j = i + 1;
      while (j < closeIdx) {
        const cellTok = tokens[j];
        if (cellTok.type === "th_open" || cellTok.type === "td_open") {
          const isHeader = cellTok.type === "th_open";
          const cellClose = findClosingIndex(
            tokens,
            j,
            cellTok.type,
            isHeader ? "th_close" : "td_close"
          );
          const inlineTok = tokens[j + 1];
          const inlineContent =
            inlineTok && inlineTok.type === "inline"
              ? parseInlineTokens(inlineTok.children || [])
              : [];
          const styleAttr = cellTok.attrGet("style") || "";
          const alignMatch = styleAttr.match(/text-align:\s*(left|center|right)/);
          const align = alignMatch ? alignMatch[1] : null;
          const para = emdeSchema.nodes.paragraph.create(null, inlineContent);
          const cellNode = (
            isHeader ? emdeSchema.nodes.table_header : emdeSchema.nodes.table_cell
          ).create({ align }, [para]);
          cells.push(cellNode);
          j = cellClose + 1;
        } else {
          j++;
        }
      }
      if (cells.length > 0) {
        const rowIdx = rows.length;
        const rowNode = emdeSchema.nodes.table_row.create(null, cells);
        const mappedRange = mapToLineRange(rowTok.map, lineOffset, segLines);
        const fallbackLine =
          tableStartLine !== undefined
            ? rowIdx === 0
              ? tableStartLine
              : tableStartLine + 1 + rowIdx
            : undefined;
        attachLineRange(
          rowNode,
          mappedRange ??
            (fallbackLine !== undefined
              ? { startLine: fallbackLine, endLine: fallbackLine }
              : null)
        );
        rows.push(rowNode);
      }
      i = closeIdx + 1;
    } else {
      i++;
    }
  }
  return rows;
}

const SAFE_INLINE_HTML_MARKS: Record<
  string,
  "underline" | "kbd" | "sub" | "sup" | "highlight"
> = {
  u: "underline",
  kbd: "kbd",
  sub: "sub",
  sup: "sup",
  mark: "highlight",
};

const INLINE_BR_RE = /^<br\s*\/?>$/i;
const INLINE_OPEN_TAG_RE = /^<(u|kbd|sub|sup|mark)>$/i;
const INLINE_CLOSE_TAG_RE = /^<\/(u|kbd|sub|sup|mark)>$/i;

function hasMatchingClosingHtmlTag(children: Token[], fromIdx: number, tagLower: string): boolean {
  let depth = 0;
  for (let i = fromIdx + 1; i < children.length; i++) {
    const t = children[i];
    if (t.type !== "html_inline") continue;
    const raw = t.content.trim();
    const open = raw.match(INLINE_OPEN_TAG_RE);
    if (open && open[1].toLowerCase() === tagLower) {
      depth++;
      continue;
    }
    const close = raw.match(INLINE_CLOSE_TAG_RE);
    if (close && close[1].toLowerCase() === tagLower) {
      if (depth === 0) return true;
      depth--;
    }
  }
  return false;
}

function parseInlineTokens(children: Token[]): PMNode[] {
  const out: PMNode[] = [];
  const activeMarks: Mark[] = [];

  for (let idx = 0; idx < children.length; idx++) {
    const tok = children[idx];
    switch (tok.type) {
      case "text":
        if (tok.content) out.push(emdeSchema.text(tok.content, activeMarks));
        break;
      case "math_inline":
        out.push(emdeSchema.nodes.math_inline.create({ latex: tok.content }));
        break;
      case "code_inline":
        if (tok.content) {
          out.push(
            emdeSchema.text(tok.content, [...activeMarks, emdeSchema.marks.code.create()])
          );
        }
        break;
      case "softbreak":
        out.push(emdeSchema.text("\n", activeMarks));
        break;
      case "hardbreak":
        out.push(emdeSchema.nodes.hard_break.create());
        break;
      case "strong_open":
        activeMarks.push(emdeSchema.marks.strong.create());
        break;
      case "strong_close":
        popMark(activeMarks, "strong");
        break;
      case "em_open":
        activeMarks.push(emdeSchema.marks.em.create());
        break;
      case "em_close":
        popMark(activeMarks, "em");
        break;
      case "s_open":
        activeMarks.push(emdeSchema.marks.strike.create());
        break;
      case "s_close":
        popMark(activeMarks, "strike");
        break;
      case "mark_open":
        activeMarks.push(emdeSchema.marks.highlight.create());
        break;
      case "mark_close":
        popMark(activeMarks, "highlight");
        break;
      case "sup_open":
        activeMarks.push(emdeSchema.marks.sup.create());
        break;
      case "sup_close":
        popMark(activeMarks, "sup");
        break;
      case "sub_open":
        activeMarks.push(emdeSchema.marks.sub.create());
        break;
      case "sub_close":
        popMark(activeMarks, "sub");
        break;
      case "link_open":
        activeMarks.push(
          emdeSchema.marks.link.create({
            href: tok.attrGet("href") || "",
            title: tok.attrGet("title"),
          })
        );
        break;
      case "link_close":
        popMark(activeMarks, "link");
        break;
      case "image":
        out.push(
          emdeSchema.nodes.image.create({
            src: tok.attrGet("src") || "",
            alt: tok.content || "",
            title: tok.attrGet("title"),
          })
        );
        break;
      case "html_inline": {
        const raw = tok.content.trim();
        if (INLINE_BR_RE.test(raw)) {
          out.push(emdeSchema.nodes.hard_break.create({ asHtml: true }));
          break;
        }
        const openMatch = raw.match(INLINE_OPEN_TAG_RE);
        if (openMatch) {
          const tagLower = openMatch[1].toLowerCase();
          const markName = SAFE_INLINE_HTML_MARKS[tagLower];
          if (markName && hasMatchingClosingHtmlTag(children, idx, tagLower)) {
            const markType = emdeSchema.marks[markName];
            activeMarks.push(markType.create());
            break;
          }
        }
        const closeMatch = raw.match(INLINE_CLOSE_TAG_RE);
        if (closeMatch) {
          const tagLower = closeMatch[1].toLowerCase();
          const markName = SAFE_INLINE_HTML_MARKS[tagLower];
          if (markName && activeMarks.some((m) => m.type.name === markName)) {
            popMark(activeMarks, markName);
            break;
          }
        }
        if (tok.content) out.push(emdeSchema.text(tok.content, activeMarks));
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function popMark(stack: Mark[], name: string) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].type.name === name) {
      stack.splice(i, 1);
      return;
    }
  }
}

/**
 * Returns the exact Markdown source slice for a top-level ProseMirror block, reusing its
 * original `rawSource` ONLY if its `rawHash` still matches the current node fingerprint.
 * Shared by both serialization and `scrollToLine` so line mapping never reads stale `rawSource`.
 */
export function getBlockSource(child: PMNode): string {
  let source = blockSources.get(child);
  if (source === undefined) {
    const fresh = serializeBlockFresh(child);
    const rawId = child.attrs.rawId as number | null | undefined;
    const entry = rawId != null ? rawOriginRegistry.get(rawId) : undefined;
    source =
      entry && fingerprint(child, fresh) === entry.rawHash
        ? entry.rawSource
        : fresh;
    blockSources.set(child, source);
  }
  return source;
}

/**
 * Serialize a ProseMirror doc back to Markdown using block-level roundtrip preservation:
 * any top-level block whose fingerprint matches its loaded `rawHash` emits its exact original
 * `rawSource` verbatim, ensuring zero unrelated Git Diff churn.
 */
export function serializeDocToMarkdown(doc: PMNode, ctx?: RoundtripContext): string {
  let joined = "";
  let previousComment = false;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    const source = getBlockSource(child);
    // A source anchor stays directly attached to its fenced block.
    if (i) joined += previousComment && child.type === emdeSchema.nodes.code_block ? "\n" : "\n\n";
    joined += source;
    previousComment = child.type === emdeSchema.nodes.html_comment;
  }

  if (ctx?.referenceDefs && ctx.referenceDefs.length > 0) {
    const refs = ctx.referenceDefs.join("\n\n");
    joined = joined ? `${joined}\n\n${refs}` : refs;
  }

  if (ctx?.trailingNewline && !joined.endsWith("\n")) {
    joined += "\n";
  }
  if (ctx?.eol === "\r\n") {
    joined = joined.replace(/\n/g, "\r\n");
  }
  return joined;
}

export function serializeBlockFresh(node: PMNode, indent = ""): string {
  switch (node.type.name) {
    case "frontmatter":
      return `---\n${node.attrs.content}\n---`;
    case "html_comment":
      return String(node.attrs.content || "");
    case "paragraph":
      return indent + serializeInline(node);
    case "heading": {
      const hashes = "#".repeat(Number(node.attrs.level) || 1);
      return `${indent}${hashes} ${serializeInline(node)}`;
    }
    case "horizontal_rule":
      return `${indent}---`;
    case "math_block":
      return `$$\n${node.attrs.latex}\n$$`;
    case "diagram_embed":
      return `![${node.attrs.alt || ""}](${node.attrs.src})`;
    case "code_block": {
      const fenceChar = String(node.attrs.fence || "```").startsWith("~") ? "~" : "`";
      const info = String(node.attrs.info || node.attrs.language || "").trim();
      const body = node.textContent;
      const fenceRe = fenceChar === "~" ? /~+/g : /`+/g;
      let maxRun = 2;
      for (const m of body.matchAll(fenceRe)) {
        if (m[0].length > maxRun) maxRun = m[0].length;
      }
      const fence = fenceChar.repeat(maxRun + 1);
      return `${indent}${fence}${info}\n${body}\n${indent}${fence}`;
    }
    case "blockquote": {
      const innerLines: string[] = [];
      const callout = normalizeCalloutKind(node.attrs.callout as string | null);
      if (callout) {
        innerLines.push(`> [!${callout.toUpperCase()}]`);
      }
      node.forEach((child, _offset, idx) => {
        if (idx > 0) innerLines.push(">");
        const rendered = serializeBlockFresh(child);
        for (const line of rendered.split("\n")) {
          innerLines.push(line ? `> ${line}` : ">");
        }
      });
      return innerLines.map((l) => indent + l).join("\n");
    }
    case "bullet_list": {
      const marker = String(node.attrs.marker || "-");
      const lines: string[] = [];
      node.forEach((item) => {
        lines.push(serializeListItem(item, `${marker} `, indent));
      });
      return lines.join("\n");
    }
    case "ordered_list": {
      let num = Number(node.attrs.order) || 1;
      const lines: string[] = [];
      node.forEach((item) => {
        lines.push(serializeListItem(item, `${num}. `, indent));
        num++;
      });
      return lines.join("\n");
    }
    case "table":
      return serializeTable(node);
    default:
      return node.textContent;
  }
}

function serializeListItem(item: PMNode, prefix: string, indent: string): string {
  const checked = item.attrs.checked as boolean | null;
  const taskPrefix =
    typeof checked === "boolean" ? (checked ? "[x] " : "[ ] ") : "";
  const lines: string[] = [];
  const subIndent = indent + " ".repeat(prefix.length);

  item.forEach((child, _offset, idx) => {
    if (idx === 0) {
      lines.push(`${indent}${prefix}${taskPrefix}${serializeInline(child)}`);
    } else {
      lines.push(serializeBlockFresh(child, subIndent));
    }
  });
  return lines.join("\n");
}

function serializeTable(table: PMNode): string {
  const rows: string[][] = [];
  const aligns: (string | null)[] = [];

  table.forEach((row, _off, rowIdx) => {
    const cells: string[] = [];
    row.forEach((cell) => {
      if (rowIdx === 0) aligns.push((cell.attrs.align as string | null) ?? null);
      const cellParts: string[] = [];
      for (let k = 0; k < cell.childCount; k++) {
        cellParts.push(serializeInline(cell.child(k), true));
      }
      cells.push(cellParts.join("<br>"));
    });
    rows.push(cells);
  });

  if (rows.length === 0) return "";
  const colCount = rows[0].length;
  const sep = Array.from({ length: colCount }, (_, i) => {
    const a = aligns[i];
    if (a === "center") return ":---:";
    if (a === "right") return "---:";
    if (a === "left") return ":---";
    return "---";
  });

  const fmtRow = (r: string[]) => `| ${r.join(" | ")} |`;
  return [fmtRow(rows[0]), fmtRow(sep), ...rows.slice(1).map(fmtRow)].join("\n");
}

const INLINE_MARK_ORDER: Record<string, number> = {
  link: 0,
  strike: 1,
  highlight: 2,
  strong: 3,
  em: 4,
  underline: 5,
  kbd: 6,
  sub: 7,
  sup: 8,
};

function orderContainerMarks(marks: readonly Mark[]): Mark[] {
  return marks
    .filter((m) => m.type.name in INLINE_MARK_ORDER)
    .sort((a, b) => INLINE_MARK_ORDER[a.type.name] - INLINE_MARK_ORDER[b.type.name]);
}

function markOpenToken(mark: Mark): string {
  switch (mark.type.name) {
    case "link":
      return "[";
    case "strike":
      return "~~";
    case "highlight":
      return "==";
    case "strong":
      return "**";
    case "em":
      return "*";
    case "underline":
      return "<u>";
    case "kbd":
      return "<kbd>";
    case "sub":
      return "<sub>";
    case "sup":
      return "<sup>";
    default:
      return "";
  }
}

function markCloseToken(mark: Mark): string {
  switch (mark.type.name) {
    case "link": {
      const titlePart = mark.attrs.title ? ` "${mark.attrs.title}"` : "";
      return `](${mark.attrs.href}${titlePart})`;
    }
    case "strike":
      return "~~";
    case "highlight":
      return "==";
    case "strong":
      return "**";
    case "em":
      return "*";
    case "underline":
      return "</u>";
    case "kbd":
      return "</kbd>";
    case "sub":
      return "</sub>";
    case "sup":
      return "</sup>";
    default:
      return "";
  }
}

function formatInlineCode(raw: string, inTableCell: boolean): string {
  // GFM splits table cell pipes before inline code parsing, and unescapes `\|` inside code spans.
  const text = inTableCell ? raw.replace(/\|/g, "\\|") : raw;
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const delim = "`".repeat(maxRun + 1);
  const needsPadding =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.length > 0 && text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0);
  return needsPadding ? `${delim} ${text} ${delim}` : `${delim}${text}${delim}`;
}

function escapeMarkdownText(text: string, inTableCell: boolean): string {
  let s = text
    // Escape backslashes before ASCII punctuation (including `\`) so literal escapes round-trip
    .replace(/\\(?=[\\`*_{}[\]()#+\-.!~=|<>:$])/g, "\\\\")
    // Escape literal `*`, `` ` ``, `[`, `]`
    .replace(/([*`[\]])/g, "\\$1")
    // Escape `_` outside intraword snake_case identifiers (`UART_Init` stays clean, `_em_` is escaped)
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "\\_")
    // Escape strikethrough `~~`
    .replace(/~~/g, "\\~\\~")
    // Escape supported inline HTML tags so literal text `<u>` / `<br>` never morphs into marks
    .replace(/<(\/?(?:u|kbd|sub|sup|mark|br)\b)/gi, "\\<$1");

  // Escape `==` only when it could otherwise form a `==highlight==` pair (keeps `a == 0 && b == 1` clean)
  if (/(?<!=)==(?![=\s])[^\n]*?(?<![=\s])==(?!=)/.test(s)) {
    s = s.replace(/==/g, "\\=\\=");
  }

  // Escape `$` only when it could otherwise be parsed as math (`$$` or balanced `$...$`)
  if (/\$\$|\$[^\n$]+\$/.test(s)) {
    s = s.replace(/\$/g, "\\$");
  }
  if (inTableCell) {
    s = s.replace(/\|/g, "\\|");
  }
  return s;
}

const FLANKING_MARKS = new Set(["strong", "em", "strike", "highlight"]);

function serializeInlineLeaf(child: PMNode, inTableCell: boolean): string {
  if (child.type === emdeSchema.nodes.hard_break) {
    return inTableCell || child.attrs.asHtml ? "<br>" : "  \n";
  }
  if (child.type === emdeSchema.nodes.image) {
    const titlePart = child.attrs.title ? ` "${child.attrs.title}"` : "";
    return `![${child.attrs.alt || ""}](${child.attrs.src}${titlePart})`;
  }
  if (child.type === emdeSchema.nodes.math_inline) {
    const rawLatex = String(child.attrs.latex || "");
    const latex = inTableCell ? rawLatex.replace(/(?<!\\)\|/g, "\\|") : rawLatex;
    return `$${latex}$`;
  }
  if (child.isText && child.text) {
    const hasCode = child.marks.some((m) => m.type === emdeSchema.marks.code);
    return hasCode
      ? formatInlineCode(child.text, inTableCell)
      : escapeMarkdownText(child.text, inTableCell);
  }
  return "";
}

function serializeInline(parent: PMNode, inTableCell = false): string {
  const items: Array<{ node: PMNode; marks: Mark[] }> = [];
  parent.forEach((child) => {
    items.push({ node: child, marks: orderContainerMarks(child.marks) });
  });

  const renderRange = (start: number, end: number, depth: number): string => {
    let out = "";
    let i = start;
    while (i < end) {
      const mark = items[i].marks[depth];
      if (!mark) {
        out += serializeInlineLeaf(items[i].node, inTableCell);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < end && items[j].marks[depth]?.eq(mark)) {
        j++;
      }
      const inner = renderRange(i, j, depth + 1);
      if (FLANKING_MARKS.has(mark.type.name)) {
        const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (!m || !m[2]) {
          out += inner;
        } else {
          out += `${m[1]}${markOpenToken(mark)}${m[2]}${markCloseToken(mark)}${m[3]}`;
        }
      } else {
        out += `${markOpenToken(mark)}${inner}${markCloseToken(mark)}`;
      }
      i = j;
    }
    return out;
  };

  return renderRange(0, items.length, 0);
}
