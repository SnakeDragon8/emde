import type { EditorView } from "@codemirror/view";
import type { FenceHighlightRequest } from "@/types/emde";
import { bridge } from "@/services/bridge";
import { isTreeSitterBackendLang, setTsSpansEffect } from "./treeSitterPlugin";

export interface MarkdownFenceRegion {
  language: string;
  fenceFrom: number;
  contentFrom: number;
  contentTo: number;
  fenceTo: number;
  /** 1-based line number in the Markdown document where code body starts. */
  startLine: number;
  /** 1-based line number in the Markdown document where code body ends (inclusive). */
  endLine: number;
  code: string;
  anchor: { src: string; startLine?: number } | null;
}

const OPEN_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const ANCHOR_COMMENT_RE = /<!--\s*emde:([\s\S]*?)-->/;

function parseAnchorComment(line: string): { src: string; startLine?: number } | null {
  const m = line.match(ANCHOR_COMMENT_RE);
  if (!m) return null;
  const body = m[1];
  const srcMatch = body.match(/\bsrc\s*=\s*"([^"]+)"/);
  if (!srcMatch?.[1]) return null;
  const linesMatch = body.match(/\blines\s*=\s*"(\d+)(?:-\d+)?"/);
  const startLine = linesMatch ? Number.parseInt(linesMatch[1], 10) : undefined;
  return {
    src: srcMatch[1].trim(),
    ...(Number.isFinite(startLine) && (startLine ?? 0) > 0 ? { startLine } : {}),
  };
}

/**
 * Parse all CommonMark fenced code blocks inside a Markdown text document,
 * capturing exact UTF-16 ranges, 1-based line spans, language info, and preceding
 * `<!-- emde:src="..." -->` anchor comments so Markdown views share the exact
 * same Tree-sitter highlighting & symbol interaction model as standalone code views.
 */
export function parseMarkdownFences(docText: string): MarkdownFenceRegion[] {
  const regions: MarkdownFenceRegion[] = [];
  const lines = docText.split("\n");
  let offset = 0;

  let pendingAnchor: { src: string; startLine?: number } | null = null;
  let open:
    | {
        char: string;
        len: number;
        language: string;
        fenceFrom: number;
        contentFrom: number;
        startLine: number;
        anchor: { src: string; startLine?: number } | null;
      }
    | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const lineStart = offset;
    const lineEnd = offset + rawLine.length;
    const nextOffset = lineEnd + (i + 1 < lines.length ? 1 : 0);
    const lineNo = i + 1;

    if (!open) {
      const trimmed = line.trim();
      if (trimmed.startsWith("<!--") && trimmed.includes("emde:")) {
        pendingAnchor = parseAnchorComment(trimmed);
        offset = nextOffset;
        continue;
      }
      const m = line.match(OPEN_FENCE_RE);
      if (m) {
        const marker = m[1];
        const info = m[2].trim();
        // CommonMark: backtick fence info string cannot contain backticks
        if (!(marker[0] === "`" && info.includes("`"))) {
          const lang = info.split(/\s+/)[0]?.toLowerCase() ?? "";
          open = {
            char: marker[0],
            len: marker.length,
            language: lang,
            fenceFrom: lineStart,
            contentFrom: Math.min(nextOffset, docText.length),
            startLine: lineNo + 1,
            anchor: pendingAnchor,
          };
          pendingAnchor = null;
          offset = nextOffset;
          continue;
        }
      }
      if (trimmed.length > 0) {
        pendingAnchor = null;
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]{0,3}${open.char}{${open.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        const contentTo = lineStart > open.contentFrom ? lineStart - 1 : open.contentFrom;
        const rawBody = docText.slice(open.contentFrom, contentTo);
        const body = rawBody.endsWith("\r") ? rawBody.slice(0, -1) : rawBody;
        if (open.language && body.length > 0) {
          regions.push({
            language: open.language,
            fenceFrom: open.fenceFrom,
            contentFrom: open.contentFrom,
            contentTo,
            fenceTo: lineEnd,
            startLine: open.startLine,
            endLine: Math.max(open.startLine, lineNo - 1),
            code: body,
            anchor: open.anchor,
          });
        }
        open = null;
      }
    }

    offset = nextOffset;
  }

  // Unclosed fence reaching EOF
  if (open && open.language && open.contentFrom < docText.length) {
    const body = docText.slice(open.contentFrom);
    if (body.length > 0) {
      regions.push({
        language: open.language,
        fenceFrom: open.fenceFrom,
        contentFrom: open.contentFrom,
        contentTo: docText.length,
        fenceTo: docText.length,
        startLine: open.startLine,
        endLine: Math.max(open.startLine, lines.length),
        code: body,
        anchor: open.anchor,
      });
    }
  }

  return regions;
}

/** Find the Markdown fenced code region containing UTF-16 offset `pos`, if any. */
export function findMarkdownFenceAt(
  regions: readonly MarkdownFenceRegion[],
  pos: number
): MarkdownFenceRegion | null {
  let lo = 0;
  let hi = regions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = regions[mid];
    if (pos < r.contentFrom) {
      hi = mid - 1;
    } else if (pos > r.contentTo) {
      lo = mid + 1;
    } else {
      return r;
    }
  }
  return null;
}

/**
 * Find an inline backtick code span (`` `FOC_StepCurrentLoop` ``) on a Markdown prose line
 * covering `offset`, returning its inner identifier/number range if present.
 */
export function findMarkdownInlineCodeAt(
  lineText: string,
  offset: number
): { start: number; end: number; text: string } | null {
  let i = 0;
  while (i < lineText.length) {
    if (lineText[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < lineText.length && lineText[i + tickLen] === "`") tickLen++;
      const openEnd = i + tickLen;
      let j = openEnd;
      let closeStart = -1;
      while (j < lineText.length) {
        if (lineText[j] === "`") {
          let closeLen = 0;
          while (j + closeLen < lineText.length && lineText[j + closeLen] === "`") closeLen++;
          if (closeLen === tickLen) {
            closeStart = j;
            break;
          }
          j += closeLen;
          continue;
        }
        j++;
      }
      if (closeStart > openEnd) {
        if (offset >= openEnd && offset <= closeStart) {
          return {
            start: openEnd,
            end: closeStart,
            text: lineText.slice(openEnd, closeStart),
          };
        }
        i = closeStart + tickLen;
        continue;
      }
      i = openEnd;
      continue;
    }
    i++;
  }
  return null;
}

function utf8ByteOffsetAt(text: string, charPos: number): number {
  let bytes = 0;
  const limit = Math.min(charPos, text.length);
  for (let i = 0; i < limit; ) {
    const cp = text.codePointAt(i)!;
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    i += cp > 65535 ? 2 : 1;
  }
  return bytes;
}

/**
 * Batch-highlight all Tree-sitter-backed fenced code blocks inside a Markdown CodeMirror view
 * in ONE IPC call, dispatching unified `.emde-ts-*` decorations + AST navigation token roles.
 */
export async function syncMarkdownFences(
  view: EditorView,
  isCurrent: () => boolean
): Promise<void> {
  const docText = view.state.doc.toString();
  const regions = parseMarkdownFences(docText);
  const tsRegions = regions.filter((r) => isTreeSitterBackendLang(r.language));
  if (!tsRegions.length) {
    view.dispatch({ effects: setTsSpansEffect.of([]) });
    return;
  }

  // Compute exact UTF-8 byte offsets in a single incremental forward pass over the Markdown doc
  let charCursor = 0;
  let byteCursor = 0;
  const requests: FenceHighlightRequest[] = [];
  for (const r of tsRegions) {
    if (r.contentFrom > charCursor) {
      byteCursor += utf8ByteOffsetAt(docText.slice(charCursor, r.contentFrom), r.contentFrom - charCursor);
      charCursor = r.contentFrom;
    }
    requests.push({
      language: r.language,
      code: r.code,
      byteOffset: byteCursor,
      ...(r.anchor?.src ? { anchorSrc: r.anchor.src } : {}),
      ...(r.anchor?.startLine ? { anchorStartLine: r.anchor.startLine } : {}),
    });
  }

  try {
    const spans = await bridge.highlightMarkdownFences(requests, isCurrent);
    if (!isCurrent() || view.state.doc.toString() !== docText) return;
    view.dispatch({ effects: setTsSpansEffect.of(spans) });
  } catch {
    // Keep CM6 Markdown fallback highlighting on error
  }
}
