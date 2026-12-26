import type { EditorView } from "@codemirror/view";
import type { FenceHighlightRequest, HighlightSpan } from "@/types/emde";
import { bridge } from "@/services/bridge";
import { parseSourceAnchorMeta } from "@/utils/anchorComment";
import { utf8ByteOffsetAt } from "@/utils/utf8";
import { isTreeSitterBackendLang, setTsSpansEffect } from "./treeSitterPlugin";

const MAX_FENCE_SPAN_CACHE = 512;
const fenceSpanCache = new Map<string, HighlightSpan[]>();

function makeFenceContentKey(r: MarkdownFenceRegion): string {
  return `${r.language}\0${r.anchor?.src ?? ""}\0${r.anchor?.startLine ?? 0}\0${r.code}`;
}

function putFenceSpanCache(key: string, spans: HighlightSpan[]): void {
  if (fenceSpanCache.has(key)) fenceSpanCache.delete(key);
  fenceSpanCache.set(key, spans);
  if (fenceSpanCache.size > MAX_FENCE_SPAN_CACHE) {
    const oldest = fenceSpanCache.keys().next().value;
    if (oldest !== undefined) fenceSpanCache.delete(oldest);
  }
}

export function clearMarkdownFenceCache(): void {
  fenceSpanCache.clear();
}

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

function parseAnchorComment(line: string): { src: string; startLine?: number } | null {
  const meta = parseSourceAnchorMeta(line);
  if (!meta) return null;
  const lineMatch = meta.locatorLabel.match(/^L(\d+)/);
  const startLine = lineMatch ? Number.parseInt(lineMatch[1], 10) : undefined;
  return {
    src: meta.src,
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

/**
 * Batch-highlight all Tree-sitter-backed fenced code blocks inside a Markdown CodeMirror view.
 * Caches each fence's relative spans strictly by content (decoupled from document `byteOffset`),
 * so editing prose or 1 line above 40 code blocks incurs ZERO Rust re-parses for unchanged blocks.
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
  const located: Array<{ region: MarkdownFenceRegion; byteOffset: number; key: string }> = [];
  for (const r of tsRegions) {
    if (r.contentFrom > charCursor) {
      byteCursor += utf8ByteOffsetAt(docText.slice(charCursor, r.contentFrom), r.contentFrom - charCursor);
      charCursor = r.contentFrom;
    }
    located.push({ region: r, byteOffset: byteCursor, key: makeFenceContentKey(r) });
  }

  // Pack ONLY uncached unique fences into a single batch IPC using synthetic non-overlapping strides
  const missingByKey = new Map<
    string,
    { region: MarkdownFenceRegion; strideStart: number; strideEnd: number }
  >();
  const batchRequests: FenceHighlightRequest[] = [];
  let syntheticOffset = 0;
  for (const item of located) {
    if (fenceSpanCache.has(item.key) || missingByKey.has(item.key)) continue;
    const codeByteLen = utf8ByteOffsetAt(item.region.code, item.region.code.length);
    const strideStart = syntheticOffset;
    const strideEnd = strideStart + codeByteLen;
    syntheticOffset = strideEnd + 16; // clean gap between packed virtual fences
    missingByKey.set(item.key, { region: item.region, strideStart, strideEnd });
    batchRequests.push({
      language: item.region.language,
      code: item.region.code,
      byteOffset: strideStart,
      ...(item.region.anchor?.src ? { anchorSrc: item.region.anchor.src } : {}),
      ...(item.region.anchor?.startLine ? { anchorStartLine: item.region.anchor.startLine } : {}),
    });
  }

  try {
    if (batchRequests.length > 0) {
      const fetched = await bridge.highlightMarkdownFences(batchRequests, isCurrent);
      if (!isCurrent() || view.state.doc.toString() !== docText) return;

      // Demultiplex packed spans back to 0-based per-fence relative coordinates & cache each fence
      const missingEntries = Array.from(missingByKey.entries());
      const buckets: HighlightSpan[][] = missingEntries.map(() => []);
      let bIdx = 0;
      for (let i = 0; i < fetched.length; i++) {
        const s = fetched[i];
        while (bIdx < missingEntries.length && s.startByte >= missingEntries[bIdx][1].strideEnd) {
          bIdx++;
        }
        if (bIdx >= missingEntries.length) break;
        const entry = missingEntries[bIdx][1];
        if (s.startByte >= entry.strideStart && s.endByte <= entry.strideEnd) {
          buckets[bIdx].push(
            s.role
              ? {
                  startByte: s.startByte - entry.strideStart,
                  endByte: s.endByte - entry.strideStart,
                  kind: s.kind,
                  role: s.role,
                }
              : {
                  startByte: s.startByte - entry.strideStart,
                  endByte: s.endByte - entry.strideStart,
                  kind: s.kind,
                }
          );
        }
      }
      for (let i = 0; i < missingEntries.length; i++) {
        putFenceSpanCache(missingEntries[i][0], buckets[i]);
      }
    }

    if (!isCurrent() || view.state.doc.toString() !== docText) return;

    // Shift cached relative spans by each fence's current document byteOffset (already sorted)
    const merged: HighlightSpan[] = [];
    for (const item of located) {
      const relSpans = fenceSpanCache.get(item.key);
      if (!relSpans || relSpans.length === 0) continue;
      // Touch LRU order
      fenceSpanCache.delete(item.key);
      fenceSpanCache.set(item.key, relSpans);
      const off = item.byteOffset;
      for (let i = 0; i < relSpans.length; i++) {
        const s = relSpans[i];
        merged.push(
          s.role
            ? { startByte: s.startByte + off, endByte: s.endByte + off, kind: s.kind, role: s.role }
            : { startByte: s.startByte + off, endByte: s.endByte + off, kind: s.kind }
        );
      }
    }
    view.dispatch({ effects: setTsSpansEffect.of(merged) });
  } catch {
    // Keep CM6 Markdown fallback highlighting on error
  }
}
