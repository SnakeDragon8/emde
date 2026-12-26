import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView as CMView } from "@codemirror/view";
import { bridge } from "@/services/bridge";
import type {
  ContextMenuEntry,
  F8HighlightEntry,
  InspectorSelection,
  MacroEvalResult,
  SvdLookupHit,
  SymbolLocation,
  SymbolLookupResult,
  ViewMode,
} from "@/types/emde";
import { claimInteractionFocus } from "@/editor/interactionBus";
import { extractTermAtSelection } from "./f8Highlight";
import {
  getSyntaxTokenAt,
  hasSyntaxSpansInRange,
  isAsmLang,
  isCLikeLang,
  isLinkerLang,
  isSymbolNavigableLang,
} from "./treeSitterPlugin";
import {
  findMarkdownFenceAt,
  findMarkdownInlineCodeAt,
  parseMarkdownFences,
  type MarkdownFenceRegion,
} from "./markdownFences";
import { isAsmLocalLabel, isNonNavAsmWord, isNonNavLinkerWord } from "@/utils/asmLdShared";
import { buildFallbackMacroLocation, isSnippetOrDocumentOrigin } from "@/utils/symbolOrigin";
import { buildCodeBlockContextMenu, type CodeBlockContextMenuOptions } from "@/utils/contextMenuBuilder";
import { hasBlockingOverlay, canShowPeek, getPopoverSettleDelayMs, onDismissPassivePopovers, dismissAllPassivePopovers } from "@/utils/overlayBus";
import { referenceShortcut, type FindReferences } from "@/services/references";
import {
  closeUnpinnedFloatingBitCalculator,
  buildNumericLiteralPeek,
  findNumberAtOffset,
  openFloatingBitCalculator,
  parseNumericLiteral,
  type ParsedNumber,
} from "./engineeringDashboard";
import { isPosInCommentOrString } from "@/utils/bracketGuides";
import { findIncludeTargetAt } from "@/utils/includeTarget";
import {
  pulseSelectionCopy,
  readClipboardSafe,
  writeClipboardSafe,
} from "@/utils/copyFeedback";
import {
  getCtrlPeekActiveAbi,
  getLastCtrlPointerCoords,
  hideCtrlHoverPeek,
  isCtrlNavActive,
  peekGeneration,
  requestCtrlHoverPeek,
  scheduleHideCtrlHoverPeek,
  shouldPreserveCtrlHoverOnLeave,
  subscribeCtrlHoverReset,
  subscribeCtrlLock,
  syncCtrlPressedClass,
} from "./ctrlHoverPeek";
const setCtrlHoverEffect = StateEffect.define<{ from: number; to: number } | null>();

const ctrlHoverField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const eff of tr.effects) {
      if (eff.is(setCtrlHoverEffect)) {
        next = eff.value
          ? Decoration.set([
              Decoration.mark({ class: "emde-ctrl-link-hover" }).range(
                eff.value.from,
                eff.value.to
              ),
            ])
          : Decoration.none;
      }
    }
    return next;
  },
  provide: (f) => CMView.decorations.from(f),
});

const C_NON_NAV_KEYWORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
  "return", "goto", "const", "static", "volatile", "extern", "inline", "register", "restrict",
  "struct", "typedef", "enum", "union", "sizeof", "void", "char", "short", "int", "long", "float",
  "double", "unsigned", "signed", "bool", "_Bool", "true", "false", "NULL", "nullptr",
  "asm", "typeof", "alignas", "alignof", "static_assert", "thread_local", "noexcept", "decltype",
  "_Alignas", "_Alignof", "_Static_assert", "_Atomic", "_Noreturn", "_Thread_local",
  "__attribute__", "__attribute", "__packed", "__weak", "__inline", "__inline__", "__forceinline",
  "__asm", "__asm__", "__volatile__", "__const__", "__restrict", "__restrict__", "__typeof",
  "__typeof__", "__alignof", "__alignof__", "__extension__", "__declspec", "__noreturn", "__align",
]);

function extractCodeWordAt(
  lineText: string,
  offset: number,
  lang: string
): { start: number; end: number; word: string } {
  let s = offset;
  let e = offset;
  while (s > 0 && /[A-Za-z0-9_]/.test(lineText[s - 1])) s--;
  while (e < lineText.length && /[A-Za-z0-9_]/.test(lineText[e])) e++;
  if (isAsmLang(lang)) {
    if (s > 0 && lineText[s - 1] === "." && lineText[s] === "L") {
      s--;
    } else if (s === e && lineText[s] === "." && lineText[s + 1] === "L") {
      e = s + 1;
      while (e < lineText.length && /[A-Za-z0-9_.$]/.test(lineText[e])) e++;
    }
  }
  return { start: s, end: e, word: lineText.slice(s, e) };
}

/** Fallback word check used only when Tree-sitter spans are absent (ASM/LD StreamLanguage or initial pre-span frame). */
function isFallbackNavigableWordAt(
  codeText: string,
  lineText: string,
  relLineFrom: number,
  startInLine: number,
  word: string,
  lang = "c"
): boolean {
  if (!word) return false;
  if (isAsmLang(lang) && isAsmLocalLabel(word)) {
    const prevChar = startInLine > 0 ? lineText[startInLine - 1] : "";
    if (prevChar === "." || prevChar === "%" || /[A-Za-z0-9_]/.test(prevChar)) {
      return false;
    }
    return !isPosInCommentOrString(codeText, relLineFrom + startInLine, lang);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
    return false;
  }
  if (/^\s*#\s*$/.test(lineText.slice(0, startInLine))) {
    return false;
  }
  if (isPosInCommentOrString(codeText, relLineFrom + startInLine, lang)) {
    return false;
  }
  if (isAsmLang(lang)) {
    const prevChar = startInLine > 0 ? lineText[startInLine - 1] : "";
    if (prevChar === "." || prevChar === "%") {
      return false;
    }
    return !isNonNavAsmWord(word);
  }
  if (isLinkerLang(lang)) {
    const prevChar = startInLine > 0 ? lineText[startInLine - 1] : "";
    if (prevChar === "." || prevChar === "+") {
      return false;
    }
    return !isNonNavLinkerWord(word);
  }
  if (
    startInLine > 0 &&
    lineText[startInLine - 1] === "[" &&
    /^\]\s*"/.test(lineText.slice(startInLine + word.length))
  ) {
    return false;
  }
  return !C_NON_NAV_KEYWORDS.has(word);
}

function findFallbackNumericAt(
  codeText: string,
  lineText: string,
  relLineFrom: number,
  offset: number,
  lang = "c"
): { start: number; end: number; parsed: ParsedNumber } | null {
  const hit = findNumberAtOffset(lineText, offset);
  if (!hit) return null;
  if (isPosInCommentOrString(codeText, relLineFrom + hit.start, lang)) {
    return null;
  }
  return hit;
}

function findFallbackIncludeAt(
  codeText: string,
  lineText: string,
  relLineFrom: number,
  offset: number,
  lang = "c"
) {
  const hit = findIncludeTargetAt(lineText, offset);
  if (!hit) return null;
  const hashIdx = lineText.indexOf("#");
  if (hashIdx >= 0 && isPosInCommentOrString(codeText, relLineFrom + hashIdx, lang)) {
    return null;
  }
  return hit;
}

interface ResolvedCodeContext {
  kind: "code" | "md-fence" | "md-inline";
  lang: string;
  code: string;
  peerCode?: string;
  getPeerCode?: () => string | undefined;
  codeFrom: number;
  codeTo: number;
  localLine: number;
  anchor: { src: string; startLine?: number } | null;
  inlineText?: string;
}

type ResolvedNavTarget =
  | {
      kind: "include";
      raw: string;
      from: number;
      to: number;
      fullFrom: number;
      fullTo: number;
      line: number;
      col: number;
      ctx: ResolvedCodeContext;
    }
  | {
      kind: "symbol";
      word: string;
      from: number;
      to: number;
      line: number;
      col: number;
      ctx: ResolvedCodeContext;
    }
  | {
      kind: "number";
      parsed: ParsedNumber;
      from: number;
      to: number;
      ctx: ResolvedCodeContext;
    };

type MenuExtras = Pick<CodeBlockContextMenuOptions, "onCopyAll" | "onToggleCollapse" |
  "onTogglePreview" | "onExtractDiagram" | "darkAdaptLabel" | "onToggleDarkAdapt" | "hasDrift" | "onToggleDriftDiff" |
  "isPreviewable" | "isHtmlOrSvg" | "collapsed" | "wrapped" | "onToggleWrap" |
  "hasHistory" | "onClearHistory">;

export interface CodeInteractionContext {
  getDocKey: () => string;
  getViewMode: () => ViewMode;
  onFindReferences: FindReferences;
  getF8Highlights: () => F8HighlightEntry[];
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onOpenSymbolContext?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onSelectInspector?: (sel: InspectorSelection) => void;
}

/** Extract an SVD peripheral register candidate like `USART1->CR1`, `TIM1.BDTR`, or `USART1_CR1` at `(line, col)`. */
function extractSvdQueryAt(code: string, line: number, col: number, word: string): string | null {
  if (!word) return null;
  const lines = code.split(/\r?\n/);
  const lineText = lines[line - 1] ?? "";
  if (lineText) {
    const idx = Math.max(0, Math.min(lineText.length, col - 1));
    const before = lineText.slice(0, idx + word.length);
    const arrowMatch = before.match(/([A-Z][A-Z0-9_]*)\s*(?:->|\.)\s*([A-Z][A-Z0-9_]*)$/);
    if (arrowMatch && arrowMatch[2] === word) {
      return `${arrowMatch[1]}->${arrowMatch[2]}`;
    }
    const after = lineText.slice(Math.max(0, idx - word.length));
    const fwdMatch = after.match(/\b([A-Z][A-Z0-9_]*)\s*(?:->|\.)\s*([A-Z][A-Z0-9_]*)/);
    if (fwdMatch && fwdMatch[1] === word) {
      return `${fwdMatch[1]}->${fwdMatch[2]}`;
    }
  }
  if (/^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/.test(word)) {
    return word;
  }
  return null;
}

interface Surface {
  language: () => string;
  anchor: () => { src: string; startLine?: number } | null;
  peerCode?: () => string | undefined;
  menu: () => MenuExtras;
  preview?: () => boolean;
  file?: boolean;
  standalone?: boolean;
  readOnly?: boolean;
  lineOffset?: () => number;
  isVirtual?: () => boolean;
  onCopyPath?: (lineNo: number) => void;
}

/** Identical CM gestures and symbol coordinates for fenced blocks, whole files, and Context Window. */
export class CodeInteractions {
  private cm!: CMView;
  private disposed = false;
  private unsubscribe?: () => void;
  private ctrlHoverRange: { from: number; to: number } | null = null;
  private ctrlHoverSeq = 0;
  private pendingHoverKey: string | null = null;
  private hoverResolveGen = peekGeneration;
  private hoverResolveCache = new Map<string, boolean>();
  private hoverFrame = 0;
  private hoverPoint: { x: number; y: number } | null = null;
  private cachedMdFencesDoc: Text | null = null;
  private cachedMdFences: MarkdownFenceRegion[] = [];

  private getMarkdownFences(): readonly MarkdownFenceRegion[] {
    const doc = this.cm.state.doc;
    if (this.cachedMdFencesDoc !== doc) {
      this.cachedMdFencesDoc = doc;
      this.cachedMdFences = parseMarkdownFences(doc.toString());
    }
    return this.cachedMdFences;
  }

  /**
   * Unified context resolution across all surfaces:
   * - Standalone source files / ProseMirror code blocks -> full CM document.
   * - Markdown documents (Source Mode & Sidebar Context Window) -> active fenced code block
   *   with its own language/local coordinates/anchor, or inline backtick code span; prose -> null.
   */
  private resolveContextAt(pos: number): ResolvedCodeContext | null {
    const state = this.cm.state;
    const doc = state.doc;
    const line = doc.lineAt(pos);
    const surfaceLang = this.surface.language();

    if (surfaceLang === "markdown") {
      const fences = this.getMarkdownFences();
      const fence = findMarkdownFenceAt(fences, pos);
      if (fence) {
        return {
          kind: "md-fence",
          lang: fence.language,
          code: fence.code,
          getPeerCode: () => {
            const peerSnippets = fences
              .filter((f) => f !== fence && isSymbolNavigableLang(f.language) && f.code.trim().length > 0)
              .map((f) => f.code);
            return peerSnippets.length > 0 ? peerSnippets.join("\n") : undefined;
          },
          codeFrom: fence.contentFrom,
          codeTo: fence.contentTo,
          localLine: Math.max(1, line.number - fence.startLine + 1),
          anchor: fence.anchor,
        };
      }
      const inlineHit = findMarkdownInlineCodeAt(line.text, pos - line.from);
      if (inlineHit) {
        return {
          kind: "md-inline",
          lang: "c",
          code: "",
          getPeerCode: () => {
            const allSnippets = fences
              .filter((f) => isSymbolNavigableLang(f.language) && f.code.trim().length > 0)
              .map((f) => f.code);
            return allSnippets.length > 0 ? allSnippets.join("\n") : undefined;
          },
          codeFrom: line.from + inlineHit.start,
          codeTo: line.from + inlineHit.end,
          localLine: 1,
          anchor: null,
          inlineText: inlineHit.text,
        };
      }
      return null;
    }

    return {
      kind: "code",
      lang: surfaceLang,
      code: doc.toString(),
      codeFrom: 0,
      codeTo: doc.length,
      localLine: line.number,
      anchor: this.surface.anchor(),
    };
  }

  /** True when the screen coordinate lands inside a code region (fence or code surface). */
  hasCodeContextAt(x: number, y: number): boolean {
    if (!this.cm) return false;
    const pos = this.cm.posAtCoords({ x, y });
    return pos !== null && this.resolveContextAt(pos) !== null;
  }

  /**
   * Single source of truth for interactive code targets (Ctrl+Hover, Ctrl+Click, Shift+F12,
   * Bit Calculator, and Right-Click menu). Consumes authoritative AST/Tree-sitter token roles
   * whenever available; falls back cleanly for ASM/LD StreamLanguage & Markdown inline spans.
   */
  private resolveTargetAt(pos: number): ResolvedNavTarget | null {
    const ctx = this.resolveContextAt(pos);
    if (!ctx) return null;
    const state = this.cm.state;
    const line = state.doc.lineAt(pos);
    const offset = pos - line.from;

    // Markdown prose inline backtick span (`` `FOC_StepCurrentLoop` `` or `` `0x40010000` ``)
    if (ctx.kind === "md-inline") {
      const trimmed = (ctx.inlineText ?? "").trim();
      const parsedNum = trimmed.length <= 64 ? parseNumericLiteral(trimmed) : null;
      if (parsedNum) {
        return { kind: "number", parsed: parsedNum, from: ctx.codeFrom, to: ctx.codeTo, ctx };
      }
      const { start, end, word } = extractCodeWordAt(line.text, offset, "asm");
      const from = line.from + start;
      const to = line.from + end;
      if (
        from >= ctx.codeFrom &&
        to <= ctx.codeTo &&
        word &&
        (/^[A-Za-z_][A-Za-z0-9_]*$/.test(word) || isAsmLocalLabel(word)) &&
        !C_NON_NAV_KEYWORDS.has(word)
      ) {
        return { kind: "symbol", word, from, to, line: 1, col: 1, ctx };
      }
      return null;
    }

    const canNavSym = isSymbolNavigableLang(ctx.lang);
    const canNavInc = isCLikeLang(ctx.lang) || isAsmLang(ctx.lang);

    // Authoritative AST / Tree-sitter path (single source of truth for C/C++/inline-asm/etc.)
    if (hasSyntaxSpansInRange(state, ctx.codeFrom, ctx.codeTo)) {
      const tok = getSyntaxTokenAt(state, pos);
      if (!tok || !tok.role) {
        return null;
      }
      if (tok.role === "include") {
        if (!canNavInc) return null;
        const raw = state.sliceDoc(tok.from, tok.to);
        const innerFrom = tok.from + 1;
        const innerTo = Math.max(innerFrom, tok.to - 1);
        return {
          kind: "include",
          raw,
          from: innerFrom,
          to: innerTo,
          fullFrom: tok.from,
          fullTo: tok.to,
          line: ctx.localLine,
          col: innerFrom - line.from + 1,
          ctx,
        };
      }
      if (tok.role === "symbol") {
        if (!canNavSym) return null;
        const word = state.sliceDoc(tok.from, tok.to);
        if (!word) return null;
        return {
          kind: "symbol",
          word,
          from: tok.from,
          to: tok.to,
          line: ctx.localLine,
          col: tok.from - line.from + 1,
          ctx,
        };
      }
      if (tok.role === "number") {
        const raw = state.sliceDoc(tok.from, tok.to);
        const stripPrefix = /^[#=$]/.test(raw) ? 1 : 0;
        const numText = raw.slice(stripPrefix);
        const parsed = parseNumericLiteral(numText);
        if (!parsed) return null;
        return {
          kind: "number",
          parsed,
          from: tok.from + stripPrefix,
          to: tok.to,
          ctx,
        };
      }
      return null;
    }

    // Fallback lexical path (ASM / LD StreamLanguage or initial pre-span frame)
    const relLineFrom = Math.max(0, line.from - ctx.codeFrom);
    if (canNavInc) {
      const incHit = findFallbackIncludeAt(ctx.code, line.text, relLineFrom, offset, ctx.lang);
      if (incHit) {
        return {
          kind: "include",
          raw: incHit.raw,
          from: line.from + incHit.innerStart,
          to: line.from + incHit.innerEnd,
          fullFrom: line.from + incHit.start,
          fullTo: line.from + incHit.end,
          line: ctx.localLine,
          col: incHit.innerStart + 1,
          ctx,
        };
      }
    }
    if (canNavSym) {
      const { start: s, end: e, word } = extractCodeWordAt(line.text, offset, ctx.lang);
      if (isFallbackNavigableWordAt(ctx.code, line.text, relLineFrom, s, word, ctx.lang)) {
        return {
          kind: "symbol",
          word,
          from: line.from + s,
          to: line.from + e,
          line: ctx.localLine,
          col: s + 1,
          ctx,
        };
      }
    }
    const numHit = findFallbackNumericAt(ctx.code, line.text, relLineFrom, offset, ctx.lang);
    if (numHit) {
      return {
        kind: "number",
        parsed: numHit.parsed,
        from: line.from + numHit.start,
        to: line.from + numHit.end,
        ctx,
      };
    }
    return null;
  }

  private checkHoverCacheGen() {
    if (this.hoverResolveGen !== peekGeneration) {
      this.hoverResolveCache.clear();
      this.hoverResolveGen = peekGeneration;
    }
  }

  private setCtrlHoverRange(nextRange: { from: number; to: number } | null) {
    if (!this.cm) return;
    if (
      this.ctrlHoverRange?.from === nextRange?.from &&
      this.ctrlHoverRange?.to === nextRange?.to
    ) {
      return;
    }
    this.ctrlHoverRange = nextRange;
    this.cm.dispatch({ effects: setCtrlHoverEffect.of(nextRange) });
  }

  constructor(private ctx: CodeInteractionContext, private surfaceId: string, private surface: Surface) {}

  private get showingPreview() { return !!this.surface.preview?.(); }
  private get autoHoverDashboard() { return Boolean(this.surface.file && !this.surface.readOnly); }
  private get standaloneScroll() { return Boolean(this.surface.standalone || this.surface.file || this.surface.readOnly); }

  attach(view: CMView) {
    this.cm = view;
    if (this.standaloneScroll) {
      window.addEventListener("keydown", this.onKey);
      this.unsubscribeLock = subscribeCtrlLock((locked) => {
        if (!locked) return;
        this.cancelPending();
        const pt = getLastCtrlPointerCoords();
        if (!pt || !this.cm.contentDOM.contains(document.elementFromPoint(pt.x, pt.y))) return;
        if (this.automaticDashboard) closeUnpinnedFloatingBitCalculator();
        this.updateCtrlHoverAt(pt.x, pt.y);
      });
    }
    if (this.autoHoverDashboard) {
      view.scrollDOM.addEventListener("scroll", this.cancelPending);
      this.unsubscribePassive = onDismissPassivePopovers(this.cancelPending);
    }
    this.unsubscribe = subscribeCtrlHoverReset(() => {
      if (this.ctrlHoverRange || this.hoverFrame || this.pendingHoverKey) this.clearCtrlHover(false);
    });
  }

  destroy() {
    this.disposed = true;
    if (this.autoHoverDashboard) {
      this.cancelPending();
      this.unsubscribePassive?.();
      this.cm.scrollDOM.removeEventListener("scroll", this.cancelPending);
    }
    if (this.standaloneScroll) {
      window.removeEventListener("keydown", this.onKey);
      this.unsubscribeLock?.();
      // Only dismiss transient popovers owned by this surface so unmounting a background
      // or secondary pane never tears down an active peek/dashboard on another editor.
      if (this.automaticDashboard || this.cm?.hasFocus) {
        closeUnpinnedFloatingBitCalculator();
      }
      if (this.ctrlHoverRange !== null || this.pendingHoverKey !== null) {
        hideCtrlHoverPeek();
      }
    }
    this.unsubscribe?.();
    if (this.hoverFrame) cancelAnimationFrame(this.hoverFrame);
  }

  private unsubscribeLock?: () => void;
  private unsubscribePassive?: () => void;
  private pending?: number;
  private generation = 0;
  private target = "";
  private automaticDashboard = false;
  private cancelPending = () => {
    ++this.generation;
    window.clearTimeout(this.pending);
  };

  private onKey = (ev: KeyboardEvent) => {
    if (ev.repeat) return;
    if (ev.key === "Escape") this.cancelPending();
    if (ev.key !== "Control" && ev.key !== "Meta") return;
    this.cancelPending();
    const pt = getLastCtrlPointerCoords();
    if (!pt || !this.cm.contentDOM.contains(document.elementFromPoint(pt.x, pt.y))) return;
    if (this.automaticDashboard) closeUnpinnedFloatingBitCalculator();
    this.updateCtrlHoverAt(pt.x, pt.y);
  };

  // Resolve only settled targets. A late project reply must never open over a
  // different tab, a blocking overlay or a Ctrl preview.
  private scheduleDashboard(point?: { x: number; y: number }) {
    this.cancelPending();
    const generation = this.generation;
    const view = this.cm;
    const ready = () => generation === this.generation && document.hasFocus() &&
      !hasBlockingOverlay() && this.ctx.getViewMode() !== "write" && view.dom.isConnected &&
      !document.documentElement.classList.contains("emde-ctrl-pressed");
    if (!ready()) return;
    this.pending = window.setTimeout(async () => {
      if (!ready()) return;
      const { selection } = view.state;
      const pos = point ? view.posAtCoords(point) : selection.main.from;
      if (pos == null) return;
      const resolved = this.resolveTargetAt(pos);
      if (!resolved || resolved.kind === "include") {
        this.target = "";
        return;
      }
      const { from, to } = resolved;
      if (!point && (selection.main.from !== from || selection.main.to !== to)) {
        this.target = "";
        return;
      }
      const key = from + ":" + to;
      if (this.target === key) return;
      const start = view.coordsAtPos(from);
      const end = view.coordsAtPos(to, -1);
      if (!start || !end || (point && (point.x < start.left - 2 || point.x > end.right + 2))) return;
      this.target = key;
      const numeric = resolved.kind === "number" ? resolved : null;
      const result =
        resolved.kind === "symbol"
          ? await this.lookupSymbolForContext(
              resolved.word,
              resolved.line,
              resolved.col,
              resolved.ctx,
              false,
              false
            )
          : null;
      const evalNum = result?.macroEval?.numericValue ?? result?.peek?.numericValue;
      if (!ready() || (!numeric && evalNum == null)) return;
      closeUnpinnedFloatingBitCalculator();
      if (!canShowPeek()) return;
      const parsedFromPeek =
        !numeric && !result?.macroEval && evalNum != null
          ? parseNumericLiteral(result?.peek?.numericRaw || String(evalNum)) ??
            parseNumericLiteral(String(evalNum))
          : null;
      this.openNumericCalculatorForRange(numeric?.parsed ?? parsedFromPeek, from, to,
        point ?? { x: end.right, y: end.bottom }, result, true);
    }, getPopoverSettleDelayMs());
  }

  openMenu(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    claimInteractionFocus(this.surfaceId);
    dismissAllPassivePopovers();

    const sel = this.cm.state.selection.main;
    const hasSel = !this.showingPreview && !sel.empty;
    const selectedText = hasSel ? this.cm.state.sliceDoc(sel.from, sel.to) : "";
    const clickedPos =
      !this.showingPreview && (e.target as Element).closest(".cm-line")
        ? this.cm.posAtCoords({ x: e.clientX, y: e.clientY })
        : null;
    const clickedInsideSel =
      hasSel && clickedPos !== null && clickedPos >= sel.from && clickedPos <= sel.to;
    const clickedLine = clickedPos !== null ? this.cm.state.doc.lineAt(clickedPos) : null;
    const resolvedAtClick =
      clickedPos !== null && !clickedInsideSel ? this.resolveTargetAt(clickedPos) : null;
    const resolvedAtSel = clickedInsideSel ? this.resolveTargetAt(sel.from) : null;

    const refQuery = clickedPos !== null ? this.referenceAt(clickedPos) : undefined;
    const includeTarget =
      resolvedAtClick?.kind === "include" &&
      this.ctx.getViewMode() !== "write" &&
      Boolean(this.ctx.onOpenSymbolContext)
        ? resolvedAtClick
        : null;

    const clickedWordAtPos = (() => {
      if (clickedPos === null || includeTarget) return null;
      if (resolvedAtClick?.kind === "symbol") return resolvedAtClick.word;
      const li = clickedLine!;
      const ctx = this.resolveContextAt(clickedPos);
      const { word } = extractCodeWordAt(li.text, clickedPos - li.from, ctx?.lang ?? this.surface.language());
      return word.length >= 2 ? word : null;
    })();

    const term = includeTarget
      ? null
      : clickedInsideSel
      ? extractTermAtSelection(this.cm)
      : clickedPos !== null
      ? refQuery?.symbol ?? clickedWordAtPos
      : hasSel
      ? extractTermAtSelection(this.cm)
      : null;

    const inspectSymbolTarget = (() => {
      if (this.ctx.getViewMode() === "write" || !this.ctx.onOpenSymbolContext || !term) {
        return null;
      }
      if (clickedInsideSel && resolvedAtSel?.kind === "symbol" && resolvedAtSel.word === term) {
        return resolvedAtSel;
      }
      if (resolvedAtClick?.kind === "symbol") {
        return resolvedAtClick;
      }
      return null;
    })();

    const numTarget = (() => {
      if (this.showingPreview || this.ctx.getViewMode() === "write") return null;
      if (clickedInsideSel && selectedText.trim().length <= 64) {
        const parsedSel = parseNumericLiteral(selectedText.trim());
        if (parsedSel) {
          return { parsed: parsedSel, from: sel.from, to: sel.to };
        }
      }
      if (resolvedAtClick?.kind === "number") {
        return { parsed: resolvedAtClick.parsed, from: resolvedAtClick.from, to: resolvedAtClick.to };
      }
      if (!clickedPos && hasSel && selectedText.trim().length <= 64) {
        const parsedSel = parseNumericLiteral(selectedText.trim());
        if (parsedSel) {
          return { parsed: parsedSel, from: sel.from, to: sel.to };
        }
      }
      return null;
    })();

    const f8List = this.ctx.getF8Highlights();
    const clickedFileLine = (clickedLine?.number ?? 1) + (this.surface.lineOffset?.() ?? 0);
    const items = buildCodeBlockContextMenu({
      showingPreview: this.showingPreview,
      readOnly: this.surface.readOnly,
      ...this.surface.menu(),
      onCopyPath: this.surface.onCopyPath ? () => this.surface.onCopyPath!(clickedFileLine) : undefined,
      f8Term: term,
      isF8TermActive: Boolean(term && f8List.some((h) => h.term === term)),
      hasF8Highlights: f8List.length > 0,
      core: {
        hasSelection: hasSel,
        onCut: () => {
          if (!hasSel) return;
          writeClipboardSafe(selectedText);
          this.cm.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
          this.cm.focus();
        },
        onCopy: () => {
          if (!hasSel) return;
          writeClipboardSafe(selectedText);
          pulseSelectionCopy(this.cm.dom.querySelector(".cm-selectionLayer"));
          this.cm.focus();
        },
        onPaste: () => {
          void readClipboardSafe().then((clip) => {
            if (!clip || this.disposed) return;
            const cur = this.cm.state.selection.main;
            const insert = this.cm.state.toText(clip);
            this.cm.dispatch({
              changes: { from: cur.from, to: cur.to, insert },
              selection: { anchor: cur.from + insert.length },
            });
            this.cm.focus();
          });
        },
        onSelectAll: () => {
          this.cm.dispatch({
            selection: { anchor: 0, head: this.cm.state.doc.length },
          });
          this.cm.focus();
        },
      },
      onToggleF8Term: (t, clearOnly) => this.ctx.onToggleF8Term(t, Boolean(clearOnly)),
      onClearAllF8: () => this.ctx.onClearAllF8(),
      onInspectSymbol: includeTarget
        ? () => {
            void this.inspectSymbolInContext(
              includeTarget.raw,
              includeTarget.line,
              includeTarget.col,
              includeTarget.ctx
            );
          }
        : inspectSymbolTarget
        ? () => {
            void this.inspectSymbolInContext(
              inspectSymbolTarget.word,
              inspectSymbolTarget.line,
              inspectSymbolTarget.col,
              inspectSymbolTarget.ctx
            );
          }
        : undefined,
      onFindReferences: !includeTarget && refQuery ? () => this.ctx.onFindReferences(refQuery) : undefined,
      onOpenBitCalculator: numTarget
        ? () => this.openNumericCalculatorForRange(numTarget.parsed, numTarget.from, numTarget.to, { x: e.clientX, y: e.clientY })
        : undefined,
    });

    this.ctx.onOpenContextMenu(e.clientX, e.clientY, items);
  }

  extensions() {
    return [ctrlHoverField, CMView.updateListener.of(update => {
      if (!this.autoHoverDashboard || (!update.selectionSet && !update.docChanged)) return;
      this.cancelPending();
      this.target = "";
      if (update.docChanged) closeUnpinnedFloatingBitCalculator();
      else if (!update.state.selection.main.empty) this.scheduleDashboard();
    }), CMView.domEventHandlers({
      keydown: (ev, view) => {
        if (referenceShortcut(ev)) {
          const query = this.referenceAt(view.state.selection.main.head);
          if (!query) return false;
          ev.preventDefault();
          ev.stopPropagation();
          this.ctx.onFindReferences(query);
          return true;
        }
        return false;
      },
      mousemove: (ev) => {
        if (!document.hasFocus()) return false;
        if (isCtrlNavActive(ev)) {
          if (this.autoHoverDashboard) {
            this.cancelPending();
            if (this.automaticDashboard) closeUnpinnedFloatingBitCalculator();
          }
          syncCtrlPressedClass(true);
          this.hoverPoint = { x: ev.clientX, y: ev.clientY };
          if (!this.hoverFrame) {
            this.hoverFrame = requestAnimationFrame(() => {
              this.hoverFrame = 0;
              const pt = this.hoverPoint;
              if (pt && this.cm.dom.isConnected && document.hasFocus() &&
                  document.documentElement.classList.contains("emde-ctrl-pressed")) {
                this.updateCtrlHoverAt(pt.x, pt.y);
              }
            });
          }
        } else if (!shouldPreserveCtrlHoverOnLeave(ev)) {
          if (this.autoHoverDashboard && !ev.buttons && this.cm.state.selection.main.empty) {
            this.scheduleDashboard({ x: ev.clientX, y: ev.clientY });
          }
          this.clearCtrlHover(false);
        }
        return false;
      },
      mouseleave: (ev) => {
        if (this.autoHoverDashboard) { this.cancelPending(); this.target = ""; }
        if (shouldPreserveCtrlHoverOnLeave(ev)) return false;
        this.clearCtrlHover(false);
        return false;
      },
      mousedown: (ev, view) => {
        if (this.autoHoverDashboard) this.cancelPending();
        // Unified Ctrl+Click: C/C++ symbols -> Right Inspector Context Window; pure numbers -> Interactive Bit Calculator
        if (
          isCtrlNavActive(ev) &&
          ev.button === 0 &&
          this.ctx.getViewMode() !== "write"
        ) {
          const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY });
          if (pos !== null) {
            const target = this.resolveTargetAt(pos);
            if (target?.kind === "include" && this.ctx.onOpenSymbolContext) {
              const cStart = view.coordsAtPos(target.fullFrom);
              const cEnd =
                view.coordsAtPos(target.fullTo, -1) ||
                view.coordsAtPos(target.fullTo);
              if (
                !cStart ||
                !cEnd ||
                (ev.clientX >= Math.min(cStart.left, cEnd.left) - 4 &&
                  ev.clientX <= Math.max(cStart.right, cEnd.right) + 4)
              ) {
                ev.preventDefault();
                void this.inspectSymbolInContext(target.raw, target.line, target.col, target.ctx);
                return true;
              }
            }
            if (target?.kind === "symbol" && this.ctx.onOpenSymbolContext) {
              ev.preventDefault();
              void this.inspectSymbolInContext(target.word, target.line, target.col, target.ctx);
              return true;
            }
            if (target?.kind === "number") {
              const cStart = view.coordsAtPos(target.from);
              const cEnd = view.coordsAtPos(target.to, -1) || view.coordsAtPos(target.to);
              if (
                cStart &&
                cEnd &&
                ev.clientX >= Math.min(cStart.left, cEnd.left) - 2 &&
                ev.clientX <= Math.max(cStart.right, cEnd.right) + 2
              ) {
                ev.preventDefault();
                this.clearCtrlHover(false);
                this.openNumericCalculatorForRange(target.parsed, target.from, target.to, {
                  x: ev.clientX,
                  y: ev.clientY,
                });
                return true;
              }
            }
          }
        }
        return false;
      },
    })];
  }

  private clearCtrlHover(allowGlideGrace = false) {
    this.ctrlHoverSeq++;
    this.pendingHoverKey = null;
    if (this.hoverFrame) cancelAnimationFrame(this.hoverFrame);
    this.hoverFrame = 0;
    this.hoverPoint = null;
    this.setCtrlHoverRange(null);
    if (allowGlideGrace) {
      scheduleHideCtrlHoverPeek();
    } else {
      hideCtrlHoverPeek();
    }
  }

  private openNumericCalculatorForRange(
    parsed: ParsedNumber | null,
    from: number,
    to: number,
    pointer: { x: number; y: number },
    result?: SymbolLookupResult | null,
    automatic = false
  ) {
    this.automaticDashboard = automatic;
    const getBox = () => {
      if (!this.cm || !this.cm.dom.isConnected) return null;
      const docLen = this.cm.state.doc.length;
      if (from > docLen || to > docLen) return null;
      const cStart = this.cm.coordsAtPos(from);
      const cEnd = this.cm.coordsAtPos(to, -1) || this.cm.coordsAtPos(to);
      if (!cStart || !cEnd) return null;
      return {
        left: Math.min(cStart.left, cEnd.left),
        right: Math.max(cStart.right, cEnd.right),
        top: Math.min(cStart.top, cEnd.top),
        bottom: Math.max(cStart.bottom, cEnd.bottom),
      };
    };
    const anchorBox = getBox() ?? {
      left: pointer.x - 16,
      right: pointer.x + 16,
      top: pointer.y - 8,
      bottom: pointer.y + 8,
    };
    openFloatingBitCalculator({
      parsed,
      macroEval: result?.macroEval,
      definition: result?.definition,
      onOpenDefinition: this.ctx.onOpenSymbolContext,
      anchorBox,
      pointer,
      getDocKey: () => this.ctx.getDocKey(),
      scrollContainer: this.standaloneScroll ? this.cm.scrollDOM : this.cm.dom.closest(".emde-document-scroll, .emde-ctx-md-rendered"),
      getAnchorBox: getBox,
      onPulseCopy: () => {
        pulseSelectionCopy(this.cm.dom.querySelector(".cm-selectionLayer"));
      },
    });
  }

  updateCtrlHoverAt(x: number, y: number) {
    if (!this.cm || this.ctx.getViewMode() === "write") {
      this.clearCtrlHover(false);
      return;
    }
    const pos = this.cm.posAtCoords({ x, y });
    if (pos !== null) {
      const target = this.resolveTargetAt(pos);
      if (target?.kind === "include" && this.ctx.onOpenSymbolContext) {
        const nextRange = { from: target.from, to: target.to };
        const cFullStart = this.cm.coordsAtPos(target.fullFrom);
        const cFullEnd =
          this.cm.coordsAtPos(target.fullTo, -1) ||
          this.cm.coordsAtPos(target.fullTo);
        const cStart = this.cm.coordsAtPos(nextRange.from);
        const cEnd = this.cm.coordsAtPos(nextRange.to, -1) || this.cm.coordsAtPos(nextRange.to);
        if (
          cStart &&
          cEnd &&
          (!cFullStart ||
            !cFullEnd ||
            (x >= Math.min(cFullStart.left, cFullEnd.left) - 4 &&
              x <= Math.max(cFullStart.right, cFullEnd.right) + 4))
        ) {
          const cacheKey = `inc:${this.ctx.getDocKey()}:${this.surfaceId}:${target.ctx.anchor?.src ?? ""}:${target.ctx.codeFrom}:${target.line}:${target.raw}`;
          this.verifyAndShowCtrlHover(
            cacheKey,
            nextRange,
            {
              left: Math.min(cStart.left, cEnd.left),
              right: Math.max(cStart.right, cEnd.right),
              top: Math.min(cStart.top, cEnd.top),
              bottom: Math.max(cStart.bottom, cEnd.bottom),
            },
            () =>
              this.lookupSymbolForContext(target.raw, target.line, target.col, target.ctx, true, false)
          );
          return;
        }
      }

      if (target?.kind === "symbol" && this.ctx.onOpenSymbolContext) {
        const nextRange = { from: target.from, to: target.to };
        const cStart = this.cm.coordsAtPos(nextRange.from);
        const cEnd = this.cm.coordsAtPos(nextRange.to, -1) || this.cm.coordsAtPos(nextRange.to);
        if (cStart && cEnd) {
          const cacheKey = `cb:${this.ctx.getDocKey()}:${this.surfaceId}:${target.ctx.anchor?.src ?? ""}:${target.ctx.codeFrom}:${target.line}:${target.col}:${target.word}`;
          this.verifyAndShowCtrlHover(
            cacheKey,
            nextRange,
            {
              left: Math.min(cStart.left, cEnd.left),
              right: Math.max(cStart.right, cEnd.right),
              top: Math.min(cStart.top, cEnd.top),
              bottom: Math.max(cStart.bottom, cEnd.bottom),
            },
            () =>
              this.lookupSymbolForContext(target.word, target.line, target.col, target.ctx, true, false)
          );
        }
        return;
      }

      if (target?.kind === "number") {
        const nextRange = { from: target.from, to: target.to };
        const cStart = this.cm.coordsAtPos(nextRange.from);
        const cEnd = this.cm.coordsAtPos(nextRange.to, -1) || this.cm.coordsAtPos(nextRange.to);
        if (
          cStart &&
          cEnd &&
          x >= Math.min(cStart.left, cEnd.left) - 2 &&
          x <= Math.max(cStart.right, cEnd.right) + 2
        ) {
          this.ctrlHoverSeq++;
          this.pendingHoverKey = `num:${target.parsed.raw}`;
          this.setCtrlHoverRange(nextRange);
          requestCtrlHoverPeek({
            cacheKey: `num:${target.parsed.raw}`,
            anchorRect: {
              left: Math.min(cStart.left, cEnd.left),
              right: Math.max(cStart.right, cEnd.right),
              top: Math.min(cStart.top, cEnd.top),
              bottom: Math.max(cStart.bottom, cEnd.bottom),
            },
            fetchPeek: async () => buildNumericLiteralPeek(target.parsed),
          });
          return;
        }
      }
    }
    this.clearCtrlHover(true);
  }

  /**
   * Verified Ctrl+Hover affordance: only displays the clickable blue underline after
   * confirming a real resolvable target (`definition`, `macroEval`, or `peek`),
   * caching results per `peekGeneration` so re-hovers underline on frame 0 with zero extra IPC.
   */
  private verifyAndShowCtrlHover(
    cacheKey: string,
    nextRange: { from: number; to: number },
    anchorRect: { left: number; right: number; top: number; bottom: number },
    lookup: () => Promise<SymbolLookupResult | null>
  ) {
    this.checkHoverCacheGen();
    const cached = this.hoverResolveCache.get(cacheKey);
    if (cached === false) {
      this.ctrlHoverSeq++;
      this.pendingHoverKey = cacheKey;
      this.setCtrlHoverRange(null);
      scheduleHideCtrlHoverPeek();
      return;
    }
    if (cached === true) {
      this.ctrlHoverSeq++;
      this.pendingHoverKey = cacheKey;
      this.setCtrlHoverRange(nextRange);
      requestCtrlHoverPeek({
        cacheKey,
        anchorRect,
        fetchPeek: async () => (await lookup())?.peek ?? null,
      });
      return;
    }

    // Same in-flight uncached target: keep waiting without firing duplicate IPC
    if (this.pendingHoverKey === cacheKey) {
      return;
    }

    // Clear stale underline from any previous symbol while resolving the new target
    this.setCtrlHoverRange(null);
    const seq = ++this.ctrlHoverSeq;
    const startGen = this.hoverResolveGen;
    const doc = this.cm.state.doc;
    this.pendingHoverKey = cacheKey;

    const sharedPromise = lookup();
    void sharedPromise.then((res) => {
      if (this.disposed) return;
      const resolved = Boolean(res?.definition || res?.macroEval || res?.peek);
      if (this.hoverResolveGen === startGen) {
        if (this.hoverResolveCache.size >= 256) {
          const oldest = this.hoverResolveCache.keys().next().value;
          if (oldest !== undefined) this.hoverResolveCache.delete(oldest);
        }
        this.hoverResolveCache.set(cacheKey, resolved);
      }
      if (
        seq !== this.ctrlHoverSeq ||
        this.pendingHoverKey !== cacheKey ||
        doc !== this.cm.state.doc ||
        this.ctx.getViewMode() === "write" ||
        !document.documentElement.classList.contains("emde-ctrl-pressed")
      ) {
        return;
      }
      this.setCtrlHoverRange(resolved ? nextRange : null);
    });

    requestCtrlHoverPeek({
      cacheKey,
      anchorRect,
      fetchPeek: async () => (await sharedPromise)?.peek ?? null,
    });
  }

  private referenceAt(pos: number | null) {
    if (pos === null || this.showingPreview || this.ctx.getViewMode() === "write") return;
    const target = this.resolveTargetAt(pos);
    if (!target || target.kind !== "symbol") return;
    const anchor = target.ctx.anchor;
    const start = anchor?.startLine;
    return {
      symbol: target.word,
      origin:
        anchor && start
          ? { path: anchor.src, line: start + target.line - 1, col: target.col }
          : undefined,
    };
  }

  private async lookupSymbolForContext(
    symbolName: string,
    line: number,
    col: number,
    ctx: ResolvedCodeContext,
    allowClangd = true,
    includeContextLines = true
  ): Promise<SymbolLookupResult | null> {
    if (ctx.kind !== "md-inline" && !isSymbolNavigableLang(ctx.lang)) return null;
    const virtual = ctx.kind === "md-inline" || Boolean(this.surface.isVirtual?.());
    const anchor = ctx.anchor;
    const isWholeRealFile =
      ctx.kind === "code" &&
      Boolean(this.surface.file || (this.surface.readOnly && anchor?.startLine === 1));
    try {
      const peerCode = ctx.peerCode ?? ctx.getPeerCode?.() ?? this.surface.peerCode?.();
      const svdCandidate =
        isCLikeLang(ctx.lang) && this.ctx.getViewMode() !== "write"
          ? extractSvdQueryAt(ctx.code, line, col, symbolName)
          : null;
      const [symRes, svdHit] = await Promise.all([
        bridge.lookupCodeSymbol({
          symbolName,
          code: virtual ? "" : ctx.code,
          peerCode: peerCode || null,
          docPath: this.ctx.getDocKey() || null,
          language: ctx.lang,
          line: virtual ? undefined : line,
          col: virtual ? undefined : col,
          relPath: isWholeRealFile ? anchor?.src : undefined,
          anchorSrc: anchor?.src ?? null,
          anchorStartLine: anchor?.startLine ?? null,
          allowClangd: allowClangd && isCLikeLang(ctx.lang) && this.ctx.getViewMode() !== "write",
          abi: getCtrlPeekActiveAbi(),
          includeContextLines,
        }),
        svdCandidate ? bridge.lookupSvdRegister(svdCandidate).catch(() => null) : Promise.resolve(null),
      ]);

      if (!svdHit) return symRes;
      const enrichedPeek = symRes.peek
        ? { ...symRes.peek, svdRegister: svdHit }
        : {
            kind: "macro",
            signature: `${svdHit.peripheral}->${svdHit.register.name}`,
            metaRight: svdHit.addressHex,
            svdRegister: svdHit,
          };
      return {
        ...symRes,
        peek: enrichedPeek,
      };
    } catch {
      return null;
    }
  }

  private openSvdInspector(hit: SvdLookupHit): void {
    if (!this.ctx.onSelectInspector) return;
    const query = `${hit.peripheral}->${hit.register.name}`;
    void bridge
      .listSvdChips()
      .catch(() => [])
      .then((chips) => {
        if (this.disposed) return;
        this.ctx.onSelectInspector?.({
          kind: "svd",
          peripheral: hit.peripheral,
          register: hit.register.name,
          address: hit.addressHex,
          resetValue: hit.resetHex,
          autoOpen: true,
          hit,
          chips,
          onSelectRegister: (nextQ) => {
            void bridge.lookupSvdRegister(nextQ).then((nextHit) => {
              if (nextHit && !this.disposed) this.openSvdInspector(nextHit);
            });
          },
          onSelectChip: (chipId) => {
            void bridge.setActiveSvdChip(chipId).then(() =>
              bridge.lookupSvdRegister(query).then((nextHit) => {
                if (nextHit && !this.disposed) this.openSvdInspector(nextHit);
              })
            );
          },
        });
      });
  }

  private async inspectSymbolInContext(
    symbolName: string,
    line: number,
    col: number,
    ctx: ResolvedCodeContext
  ) {
    const doc = this.cm.state.doc;
    const res = await this.lookupSymbolForContext(symbolName, line, col, ctx);
    if (!res || this.disposed || doc !== this.cm.state.doc || this.ctx.getViewMode() === "write") return;
    if (res.definition) {
      const def =
        isSnippetOrDocumentOrigin(res.definition.origin) && !res.definition.language
          ? { ...res.definition, language: ctx.lang }
          : res.definition;
      this.ctx.onOpenSymbolContext?.(def, res.macroEval);
    } else if (res.peek?.svdRegister) {
      this.openSvdInspector(res.peek.svdRegister);
    } else if (res.macroEval) {
      this.ctx.onOpenSymbolContext?.(buildFallbackMacroLocation(res.macroEval), res.macroEval);
    }
  }
}
