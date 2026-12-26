import type { EditorView } from "prosemirror-view";
import { identifierAt } from "@/services/references";
import type { SymbolPeekInfo, ViewMode } from "@/types/emde";
import { bridge } from "@/services/bridge";
import {
  peekGeneration,
  getCtrlPeekActiveAbi,
  getLastCtrlPointerCoords,
  hideCtrlHoverPeek,
  isCtrlNavActive,
  requestCtrlHoverPeek,
  scheduleHideCtrlHoverPeek,
  shouldPreserveCtrlHoverOnKeyRelease,
  shouldPreserveCtrlHoverOnLeave,
  subscribeCtrlHoverReset,
  subscribeCtrlLock,
  syncCtrlPressedClass,
} from "@/codeblock/ctrlHoverPeek";
import {
  buildNumericLiteralPeek,
  findNumberAtOffset,
  parseNumericLiteral,
  type ParsedNumber,
} from "@/codeblock/engineeringDashboard";
import { emdeSchema } from "./schema";
import { inlineCtrlHoverKey } from "./editorPlugins";
import { collectCLikePeerCode } from "@/codeblock/peerCode";
import { isSourceAnchorComment, parseSourceAnchorMeta } from "@/utils/anchorComment";

export type ResolvedInlineNav =
  | { kind: "anchor"; rawComment: string; symbol?: string; peek?: SymbolPeekInfo | null }
  | { kind: "file"; relPath: string }
  | { kind: "symbol"; symbol: string; peek: SymbolPeekInfo | null }
  | { kind: "number"; parsed: ParsedNumber; peek: SymbolPeekInfo };

// Plain prose numeric tokens:
// - Hex (`0x...`) & Binary (`0b...`)
// - Scientific notation (`1e6`, `1.5e-3`, `2.5E+9`, `10^6`, `2.5×10^-3`, `10⁶`, `2.5×10⁻⁶`)
// - Comma-grouped thousands numbers (`10,000`, `1,000,000`, `10,000.50`)
// - Decimals (`10.00`, `3.14159`, `0.001`, `-12.5`) — strictly excluding version strings (`v0.3.2`, `1.2.3`) & IPs
const PROSE_NUMERIC_RE =
  /(?<![A-Za-z0-9_.])([+-]?(?:0[xX][0-9a-fA-F_']+[uUlL]*|0[bB][01_']+[uUlL]*|(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*[×xX*·]\s*)?10(?:\^[+-−]?\d+|[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)|(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[eE][+-]?\d+[fFlL]?|\d{1,3}(?:,\d{3})+(?:\.\d+)?[fFlL]?(?!\d)|\d+\.\d+[fFlL]?))(?![A-Za-z0-9_]|\.\d)/g;

const SUP_EXPONENT_RE = /^\s*([+-−]?\d{1,3})\s*$/;
const SUP_SCI_PREFIX_RE =
  /(?<![A-Za-z0-9_.])([+-−]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*[×xX*·]\s*)?10)$/;

export function findProseNumericAtCoords(
  v: EditorView,
  coords: { x: number; y: number }
): { parsed: ParsedNumber; range: { from: number; to: number } } | null {
  const hit = v.posAtCoords({ left: coords.x, top: coords.y });
  if (!hit) return null;
  try {
    const $pos = v.state.doc.resolve(hit.pos);
    const parent = $pos.parent;
    if (!parent.isTextblock) return null;
    const blockStart = $pos.start();

    // Pass 1: ProseMirror rich `<sup>` scientific notation (e.g. `10<sup>6</sup>`, `2.5×10<sup>-3</sup>`)
    let childOffset = 0;
    let prevTextChild: { text: string; offset: number; hasCodeOrSup: boolean } | null = null;
    for (let i = 0; i < parent.childCount; i++) {
      const child = parent.child(i);
      const hasSup = child.marks.some((m) => m.type.name === "sup");
      const hasCode = child.marks.some((m) => m.type.name === "code");
      if (child.isText && child.text && hasSup && !hasCode && prevTextChild && !prevTextChild.hasCodeOrSup) {
        const expMatch = child.text.match(SUP_EXPONENT_RE);
        if (expMatch) {
          const prefixMatch = prevTextChild.text.match(SUP_SCI_PREFIX_RE);
          if (prefixMatch && prefixMatch.index !== undefined) {
            const from = blockStart + prevTextChild.offset + prefixMatch.index;
            const to = blockStart + childOffset + child.nodeSize;
            if (hit.pos >= from && hit.pos <= to && isCoordsInsideRange(v, from, to, coords)) {
              const raw = `${prefixMatch[1]}^${expMatch[1]}`;
              const parsed = parseNumericLiteral(raw);
              if (parsed) return { parsed, range: { from, to } };
            }
          }
        }
      }
      prevTextChild =
        child.isText && child.text
          ? { text: child.text, offset: childOffset, hasCodeOrSup: hasCode || hasSup }
          : null;
      childOffset += child.nodeSize;
    }

    // Pass 2: Plain prose numeric literals (skipping inline code and sup/sub mark ranges).
    // Map inline atoms (math_inline/image/hard_break) to 1-char `\uFFFC` so offsets stay 1:1 with PM.
    const text = parent.textBetween(0, parent.content.size, "\uFFFC", "\uFFFC");
    const localOffset = hit.pos - blockStart;
    const isHeading = parent.type.name === "heading";
    PROSE_NUMERIC_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PROSE_NUMERIC_RE.exec(text)) !== null) {
      const s = m.index;
      const e = s + m[0].length;
      if (localOffset >= s && localOffset <= e) {
        // Avoid triggering on heading section numbering like `4.1 频率计算公式` at col 0
        if (isHeading && s === 0 && /^\d+\.\d+$/.test(m[0])) continue;
        const from = blockStart + s;
        const to = blockStart + e;
        if (
          v.state.doc.rangeHasMark(from, to, emdeSchema.marks.code) ||
          v.state.doc.rangeHasMark(from, to, emdeSchema.marks.sup) ||
          v.state.doc.rangeHasMark(from, to, emdeSchema.marks.sub)
        ) {
          continue;
        }
        if (!isCoordsInsideRange(v, from, to, coords)) return null;
        const parsed = parseNumericLiteral(m[0]);
        if (parsed) return { parsed, range: { from, to } };
      }
    }
  } catch {
    return null;
  }
  return null;
}

const FILE_PATH_LIKE_RE =
  /^[A-Za-z0-9_./\\-]+\.(?:c|h|cpp|hpp|cc|hh|cxx|rs|md|json|py|s|S|ld)$/i;
const SHORTCUT_LIKE_RE = /^(?:Ctrl|Alt|Shift|Cmd|Meta)\+/i;

const snippetsByDoc = new WeakMap<EditorView["state"]["doc"], string>();
export function collectDocCodeSnippets(v: EditorView): string {
  const stored = snippetsByDoc.get(v.state.doc);
  if (stored !== undefined) return stored;
  const text = collectCLikePeerCode(v.state.doc) ?? "";
  snippetsByDoc.set(v.state.doc, text);
  return text;
}

function findMatchingDocAnchor(v: EditorView, rawText: string): string | null {
  let found: string | null = null;
  const attrMatch = rawText.match(/^(region|symbol)="([^"]+)"$/);
  const exactPattern = attrMatch ? `${attrMatch[1]}="${attrMatch[2]}"` : null;
  v.state.doc.descendants((n) => {
    if (found) return false;
    if (n.type === emdeSchema.nodes.html_comment) {
      const content = String(n.attrs.content || "");
      if (isSourceAnchorComment(content)) {
        if (exactPattern && content.includes(exactPattern)) {
          found = content;
          return false;
        }
      }
    }
    return true;
  });
  return found;
}

function findDocAnchorSrcForFile(v: EditorView, rawText: string): string | null {
  const norm = rawText.replace(/\\/g, "/");
  let found: string | null = null;
  v.state.doc.descendants((n) => {
    if (found) return false;
    if (n.type === emdeSchema.nodes.html_comment) {
      const meta = parseSourceAnchorMeta(String(n.attrs.content || ""));
      if (meta) {
        const src = meta.src.replace(/\\/g, "/");
        if (src === norm || src.endsWith(`/${norm}`)) {
          found = src;
          return false;
        }
      }
    }
    return true;
  });
  return found;
}

function findCodeNodeRange(
  v: EditorView,
  codeEl: HTMLElement,
  coords?: { x: number; y: number } | null
): { from: number; to: number; text: string } | null {
  try {
    const probePos =
      (coords ? v.posAtCoords({ left: coords.x, top: coords.y })?.pos : undefined) ??
      v.posAtDOM(codeEl, 0);
    const $pos = v.state.doc.resolve(probePos);
    const after = $pos.parent.childAfter($pos.parentOffset);
    const hit = after.node?.marks.some((m) => m.type.name === "code")
      ? after
      : $pos.parent.childBefore($pos.parentOffset);
    if (!hit.node?.marks.some((m) => m.type.name === "code")) return null;
    const from = $pos.start() + hit.offset;
    return { from, to: from + hit.node.nodeSize, text: hit.node.textContent };
  } catch {
    return null;
  }
}

function isCoordsInsideRange(
  v: EditorView,
  from: number,
  to: number,
  coords: { x: number; y: number }
): boolean {
  try {
    const leftBox = v.coordsAtPos(from);
    const rightBox = v.coordsAtPos(to);
    if (Math.abs(leftBox.top - rightBox.top) <= 14) {
      return coords.x >= leftBox.left - 1 && coords.x <= rightBox.right + 1;
    }
  } catch {
    // Fall through to doc position check
  }
  const hit = v.posAtCoords({ left: coords.x, top: coords.y });
  return Boolean(hit && hit.pos >= from && hit.pos <= to);
}

function extractInlineCandidate(
  v: EditorView,
  codeEl: HTMLElement,
  coords?: { x: number; y: number } | null
): {
  key: string;
  kind: "anchor" | "file" | "symbol" | "number";
  value: string;
  symbolName?: string;
  parsed?: ParsedNumber;
  range: { from: number; to: number } | null;
} | null {
  const rawText = (codeEl.textContent || "").trim();
  if (!rawText || SHORTCUT_LIKE_RE.test(rawText)) return null;
  const codeRange = findCodeNodeRange(v, codeEl, coords);
  const fullRange = codeRange ? { from: codeRange.from, to: codeRange.to } : null;

  // Quoted anchor attributes (`symbol="FOC_StepCurrentLoop"`, `region="svpwm_sector_calc"`, `src="foo.c"`):
  // Underline & activate ONLY the inner quoted value, NEVER `symbol="` or surrounding quotes!
  const attrMatch = (codeRange?.text ?? rawText).match(/^(\s*(region|symbol|src)=")([^"]+)"\s*$/);
  if (attrMatch) {
    const prefixLen = attrMatch[1].length;
    const attrName = attrMatch[2];
    const attrVal = attrMatch[3];
    const valRange = codeRange
      ? {
          from: codeRange.from + prefixLen,
          to: codeRange.from + prefixLen + attrVal.length,
        }
      : fullRange;
    if (coords && valRange && !isCoordsInsideRange(v, valRange.from, valRange.to, coords)) {
      return null;
    }
    if (attrName === "src") {
      return { key: `file:${attrVal}`, kind: "file", value: attrVal, range: valRange };
    }
    return {
      key: `anchor:${attrName}="${attrVal}"`,
      kind: "anchor",
      value: `${attrName}="${attrVal}"`,
      symbolName: attrName === "symbol" ? attrVal : undefined,
      range: valRange,
    };
  }

  if (FILE_PATH_LIKE_RE.test(rawText)) {
    return { key: `file:${rawText}`, kind: "file", value: rawText, range: fullRange };
  }

  if (coords && codeRange) {
    const hit = v.posAtCoords({ left: coords.x, top: coords.y });
    if (hit && hit.pos >= codeRange.from && hit.pos <= codeRange.to) {
      const word = identifierAt(codeRange.text, hit.pos - codeRange.from);
      if (word) {
        const wordRange = {
          from: codeRange.from + word.start,
          to: codeRange.from + word.start + word.symbol.length,
        };
        if (isCoordsInsideRange(v, wordRange.from, wordRange.to, coords)) {
          return {
            key: `sym:${word.symbol}`,
            kind: "symbol",
            value: word.symbol,
            range: wordRange,
          };
        }
      }
      const numHit = findNumberAtOffset(codeRange.text, hit.pos - codeRange.from);
      if (numHit) {
        const numRange = {
          from: codeRange.from + numHit.start,
          to: codeRange.from + numHit.end,
        };
        if (isCoordsInsideRange(v, numRange.from, numRange.to, coords)) {
          return {
            key: `num:${numHit.parsed.raw}`,
            kind: "number",
            value: numHit.parsed.raw,
            parsed: numHit.parsed,
            range: numRange,
          };
        }
      }
    }
    return null;
  }

  const standaloneNum = parseNumericLiteral(rawText);
  if (standaloneNum) {
    return {
      key: `num:${standaloneNum.raw}`,
      kind: "number",
      value: standaloneNum.raw,
      parsed: standaloneNum,
      range: fullRange,
    };
  }

  const standalone = (codeRange?.text ?? rawText).match(
    /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(?:\(\))?\s*$/
  );
  if (standalone && identifierAt(standalone[2], 0)) {
    const symRange = codeRange
      ? {
          from: codeRange.from + standalone[1].length,
          to: codeRange.from + standalone[1].length + standalone[2].length,
        }
      : fullRange;
    return { key: `sym:${standalone[2]}`, kind: "symbol", value: standalone[2], range: symRange };
  }

  const memberChain = rawText.match(/^[A-Za-z_][A-Za-z0-9_]*(?:->|\.)([A-Za-z_][A-Za-z0-9_]*)$/);
  if (memberChain && identifierAt(memberChain[1], 0)) {
    const idx = codeRange ? codeRange.text.lastIndexOf(memberChain[1]) : -1;
    const range =
      codeRange && idx >= 0
        ? { from: codeRange.from + idx, to: codeRange.from + idx + memberChain[1].length }
        : fullRange;
    return { key: `sym:${memberChain[1]}`, kind: "symbol", value: memberChain[1], range };
  }

  return null;
}

export interface InlineCodeNavController {
  peekCached: (
    codeEl: HTMLElement,
    coords?: { x: number; y: number } | null
  ) => ResolvedInlineNav | null | undefined;
  resolve: (
    v: EditorView,
    codeEl: HTMLElement,
    coords?: { x: number; y: number } | null
  ) => Promise<{ nav: ResolvedInlineNav; range: { from: number; to: number } | null } | null>;
  attach: (view: EditorView) => () => void;
}

export function createInlineCodeNavController(opts: {
  getDocKey: () => string;
  getViewMode: () => ViewMode;
}): InlineCodeNavController {
  const inlineNavCache = new Map<string, ResolvedInlineNav | null>();
  let generation = peekGeneration;
  const checkCache = () => {
    if (generation !== peekGeneration) {
      inlineNavCache.clear();
      generation = peekGeneration;
    }
  };
  let attachedView: EditorView | null = null;

  const peekCached = (
    codeEl: HTMLElement,
    coords?: { x: number; y: number } | null
  ): ResolvedInlineNav | null | undefined => {
    if (!attachedView) return undefined;
    const cand = extractInlineCandidate(attachedView, codeEl, coords);
    if (!cand) return null;
    checkCache();
    return inlineNavCache.get(cand.key);
  };

  const resolve = async (
    v: EditorView,
    codeEl: HTMLElement,
    coords?: { x: number; y: number } | null
  ): Promise<{ nav: ResolvedInlineNav; range: { from: number; to: number } | null } | null> => {
    const cand = extractInlineCandidate(v, codeEl, coords);
    if (!cand) return null;
    checkCache();
    const start = generation;
    const doc = v.state.doc;
    if (inlineNavCache.has(cand.key)) {
      const hit = inlineNavCache.get(cand.key);
      return hit ? { nav: hit, range: cand.range } : null;
    }

    let resolved: ResolvedInlineNav | null = null;
    if (cand.kind === "anchor") {
      const rawComment = findMatchingDocAnchor(v, cand.value);
      if (rawComment) {
        let peek: SymbolPeekInfo | null = null;
        if (cand.symbolName) {
          try {
            const res = await bridge.lookupCodeSymbol({
              symbolName: cand.symbolName,
              code: collectDocCodeSnippets(v),
              docPath: opts.getDocKey() || null,
              language: "c",
              allowClangd: false,
              abi: getCtrlPeekActiveAbi(),
              includeContextLines: false,
            });
            peek = res.peek ?? null;
          } catch {
            peek = null;
          }
        }
        resolved = { kind: "anchor", rawComment, symbol: cand.symbolName, peek };
      }
    } else if (cand.kind === "file") {
      const anchorSrc = findDocAnchorSrcForFile(v, cand.value);
      if (anchorSrc) {
        resolved = { kind: "file", relPath: anchorSrc };
      } else {
        try {
          const st = await bridge.statFile(cand.value);
          if (st.exists) resolved = { kind: "file", relPath: cand.value };
        } catch {
          // File does not exist in workspace
        }
      }
    } else if (cand.kind === "number" && cand.parsed) {
      resolved = {
        kind: "number",
        parsed: cand.parsed,
        peek: buildNumericLiteralPeek(cand.parsed),
      };
    } else if (cand.kind === "symbol") {
      try {
        const res = await bridge.lookupCodeSymbol({
          symbolName: cand.value,
          code: collectDocCodeSnippets(v),
          docPath: opts.getDocKey() || null,
          language: "c",
          allowClangd: false,
          abi: getCtrlPeekActiveAbi(),
          includeContextLines: false,
        });
        if (res.definition || res.macroEval) {
          resolved = {
            kind: "symbol",
            symbol: cand.value,
            peek: res.peek ?? null,
          };
        }
      } catch {
        // Lookup failed -> treat as non-navigable
      }
    }

    if (start !== peekGeneration || v.isDestroyed || v.state.doc !== doc) return null;
    if (inlineNavCache.size >= 128) {
      const firstKey = inlineNavCache.keys().next().value;
      if (firstKey !== undefined) inlineNavCache.delete(firstKey);
    }
    inlineNavCache.set(cand.key, resolved);
    return resolved ? { nav: resolved, range: cand.range } : null;
  };

  const attach = (view: EditorView): (() => void) => {
    attachedView = view;
    let hoveredInlineCodeEl: HTMLElement | null = null;
    let inlineHoverSeq = 0;
    let hoverFrame = 0;
    let pointer: { x: number; y: number } | null = null;

    const setInlineNavRange = (next: { from: number; to: number } | null) => {
      if (view.isDestroyed) return;
      const cur = inlineCtrlHoverKey.getState(view.state) ?? null;
      if (cur === null && next === null) return;
      if (cur && next && cur.from === next.from && cur.to === next.to) return;
      view.dispatch(view.state.tr.setMeta(inlineCtrlHoverKey, next));
    };

    const clearInlineNavigable = () => {
      if (hoverFrame) cancelAnimationFrame(hoverFrame);
      hoverFrame = 0;
      pointer = null;
      inlineHoverSeq += 1;
      setInlineNavRange(null);
    };

    const triggerInlineCodePeek = (
      codeEl: HTMLElement | null,
      coords?: { x: number; y: number } | null
    ) => {
      if (!codeEl || !codeEl.isConnected || opts.getViewMode() === "write") {
        clearInlineNavigable();
        hideCtrlHoverPeek();
        return;
      }
      const seq = ++inlineHoverSeq;
      void resolve(view, codeEl, coords).then((result) => {
        if (
          seq !== inlineHoverSeq ||
          hoveredInlineCodeEl !== codeEl ||
          !codeEl.isConnected ||
          !document.documentElement.classList.contains("emde-ctrl-pressed") ||
          opts.getViewMode() === "write"
        ) {
          return;
        }
        if (!result) {
          setInlineNavRange(null);
          hideCtrlHoverPeek();
          return;
        }
        setInlineNavRange(result.range);

        const peekData =
          result.nav.kind === "symbol" || result.nav.kind === "number"
            ? result.nav.peek
            : result.nav.kind === "anchor"
            ? result.nav.peek ?? null
            : null;
        const peekSym =
          result.nav.kind === "symbol"
            ? result.nav.symbol
            : result.nav.kind === "number"
            ? `num:${result.nav.parsed.raw}`
            : result.nav.kind === "anchor"
            ? result.nav.symbol
            : undefined;

        if (peekData && peekSym) {
          let anchorRect: Pick<DOMRect, "left" | "right" | "top" | "bottom"> | undefined;
          if (result.range) {
            try {
              const lb = view.coordsAtPos(result.range.from);
              const rb = view.coordsAtPos(result.range.to);
              anchorRect = {
                left: lb.left,
                right: rb.right,
                top: Math.min(lb.top, rb.top),
                bottom: Math.max(lb.bottom, rb.bottom),
              };
            } catch {
              // Fallback to codeEl bounds
            }
          }
          anchorRect ??= codeEl.getBoundingClientRect();
          requestCtrlHoverPeek({
            cacheKey: `prose:${opts.getDocKey()}:${peekSym}`,
            anchorRect: {
              left: anchorRect.left,
              right: anchorRect.right,
              top: anchorRect.top,
              bottom: anchorRect.bottom,
            },
            fetchPeek: async () => peekData,
          });
        } else {
          hideCtrlHoverPeek();
        }
      });
    };

    const triggerPlainProseNumberPeek = (coords: { x: number; y: number } | null) => {
      if (!coords || opts.getViewMode() === "write") {
        clearInlineNavigable();
        scheduleHideCtrlHoverPeek();
        return;
      }
      const hit = findProseNumericAtCoords(view, coords);
      if (!hit) {
        clearInlineNavigable();
        scheduleHideCtrlHoverPeek();
        return;
      }
      setInlineNavRange(hit.range);
      try {
        const lb = view.coordsAtPos(hit.range.from);
        const rb = view.coordsAtPos(hit.range.to);
        requestCtrlHoverPeek({
          cacheKey: `num:${hit.parsed.raw}`,
          anchorRect: {
            left: Math.min(lb.left, rb.left),
            right: Math.max(lb.right, rb.right),
            top: Math.min(lb.top, rb.top),
            bottom: Math.max(lb.bottom, rb.bottom),
          },
          fetchPeek: async () => buildNumericLiteralPeek(hit.parsed),
        });
      } catch {
        hideCtrlHoverPeek();
      }
    };

    const onProseMouseMove = (ev: MouseEvent) => {
      if (!document.hasFocus()) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".emde-codeblock-wrapper")) {
        hoveredInlineCodeEl = null;
        clearInlineNavigable();
        return;
      }
      const codeEl = target?.closest<HTMLElement>("code.emde-inline-code") ?? null;
      hoveredInlineCodeEl = codeEl;
      if (isCtrlNavActive(ev)) {
        syncCtrlPressedClass(true);
        pointer = { x: ev.clientX, y: ev.clientY };
        if (!hoverFrame) {
          hoverFrame = requestAnimationFrame(() => {
            hoverFrame = 0;
            if (document.hasFocus() && document.documentElement.classList.contains("emde-ctrl-pressed")) {
              if (hoveredInlineCodeEl) {
                triggerInlineCodePeek(hoveredInlineCodeEl, pointer);
              } else {
                triggerPlainProseNumberPeek(pointer);
              }
            }
          });
        }
      } else if (!shouldPreserveCtrlHoverOnLeave(ev) && (hoverFrame || inlineCtrlHoverKey.getState(view.state))) {
        clearInlineNavigable();
      }
    };

    const onProseMouseLeave = (ev: MouseEvent) => {
      if (shouldPreserveCtrlHoverOnLeave(ev)) return;
      hoveredInlineCodeEl = null;
      clearInlineNavigable();
      hideCtrlHoverPeek();
    };

    const triggerHoverAtLastPointer = () => {
      const pt = getLastCtrlPointerCoords();
      let targetEl = hoveredInlineCodeEl;
      if ((!targetEl || !targetEl.isConnected) && pt) {
        const hit = document.elementFromPoint(pt.x, pt.y) as HTMLElement | null;
        if (hit && view.dom.contains(hit) && !hit.closest(".emde-codeblock-wrapper")) {
          targetEl = hit.closest<HTMLElement>("code.emde-inline-code");
          hoveredInlineCodeEl = targetEl;
        }
      }
      if (targetEl) {
        triggerInlineCodePeek(targetEl, pt);
      } else if (pt) {
        const hit = document.elementFromPoint(pt.x, pt.y) as HTMLElement | null;
        if (hit && view.dom.contains(hit) && !hit.closest(".emde-codeblock-wrapper")) {
          triggerPlainProseNumberPeek(pt);
        }
      }
    };

    const onProseCtrlPress = (ev: KeyboardEvent) => {
      if (ev.repeat) return;
      if (ev.key === "Control" || ev.key === "Meta") {
        triggerHoverAtLastPointer();
      }
    };

    const onProseCtrlRelease = (ev: KeyboardEvent) => {
      if (ev.key === "Control" || ev.key === "Meta") {
        if (shouldPreserveCtrlHoverOnKeyRelease(ev)) return;
        clearInlineNavigable();
      }
    };

    const unsubscribeCtrlHoverReset = subscribeCtrlHoverReset(() => {
      clearInlineNavigable();
    });
    const unsubscribeCtrlLock = subscribeCtrlLock((locked) => {
      if (locked) triggerHoverAtLastPointer();
      else clearInlineNavigable();
    });

    view.dom.addEventListener("mousemove", onProseMouseMove);
    view.dom.addEventListener("mouseleave", onProseMouseLeave);
    window.addEventListener("keydown", onProseCtrlPress);
    window.addEventListener("keyup", onProseCtrlRelease);

    return () => {
      clearInlineNavigable();
      unsubscribeCtrlHoverReset();
      unsubscribeCtrlLock();
      view.dom.removeEventListener("mousemove", onProseMouseMove);
      view.dom.removeEventListener("mouseleave", onProseMouseLeave);
      window.removeEventListener("keydown", onProseCtrlPress);
      window.removeEventListener("keyup", onProseCtrlRelease);
      if (attachedView === view) attachedView = null;
    };
  };

  return { peekCached, resolve, attach };
}
