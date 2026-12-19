import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView as CMView } from "@codemirror/view";
import { bridge } from "@/services/bridge";
import type { ContextMenuAction, F8HighlightEntry, MacroEvalResult, SymbolLocation, SymbolLookupResult, ViewMode } from "@/types/emde";
import { claimInteractionFocus } from "@/editor/interactionBus";
import { extractTermAtSelection } from "./f8Highlight";
import { isCLikeLang } from "./treeSitterPlugin";
import { buildCodeBlockContextMenu, type CodeBlockContextMenuOptions } from "@/utils/contextMenuBuilder";
import { hasBlockingOverlay, canShowPeek, getPopoverSettleDelayMs, onDismissPassivePopovers, dismissAllPassivePopovers } from "@/utils/overlayBus";
import { identifierAt, referenceShortcut, type FindReferences } from "@/services/references";
import {
  closeUnpinnedFloatingBitCalculator,
  buildNumericLiteralPeek,
  findNumberAtOffset,
  openFloatingBitCalculator,
  parseNumericLiteral,
  type ParsedNumber,
} from "./engineeringDashboard";
import { isPosInCommentOrString } from "@/utils/bracketGuides";
import { findIncludeTargetAt, matchIncludeLine } from "@/utils/includeTarget";
import {
  pulseSelectionCopy,
  readClipboardSafe,
  writeClipboardSafe,
} from "@/utils/copyFeedback";
import {
  getCtrlPeekActiveAbi,
  getLastCtrlPointerCoords,
  hideCtrlHoverPeek,
  requestCtrlHoverPeek,
  scheduleHideCtrlHoverPeek,
  shouldPreserveCtrlHoverOnLeave,
  subscribeCtrlHoverReset,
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

function isNavigableCodeWordAt(
  docText: string,
  lineText: string,
  lineFrom: number,
  startInLine: number,
  word: string
): boolean {
  if (!word || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(word) || C_NON_NAV_KEYWORDS.has(word)) {
    return false;
  }
  // Never underline/jump preprocessor directives (`#ifdef`, `#endif`, `#define`, `#include`, etc.)
  if (/^\s*#\s*$/.test(lineText.slice(0, startInLine))) {
    return false;
  }
  // Never underline/jump words inside comments or string/char literals
  if (isPosInCommentOrString(docText, lineFrom + startInLine)) {
    return false;
  }
  return true;
}

function findCodeNumericAt(
  docText: string,
  lineText: string,
  lineFrom: number,
  offset: number
): { start: number; end: number; parsed: ParsedNumber } | null {
  const hit = findNumberAtOffset(lineText, offset);
  if (!hit) return null;
  if (isPosInCommentOrString(docText, lineFrom + hit.start)) {
    return null;
  }
  return hit;
}

function findCodeIncludeAt(
  docText: string,
  lineText: string,
  lineFrom: number,
  offset: number
) {
  const hit = findIncludeTargetAt(lineText, offset);
  if (!hit) return null;
  const hashIdx = lineText.indexOf("#");
  if (hashIdx >= 0 && isPosInCommentOrString(docText, lineFrom + hashIdx)) {
    return null;
  }
  return hit;
}

type MenuExtras = Pick<CodeBlockContextMenuOptions, "onCopyAll" | "onToggleCollapse" |
  "onTogglePreview" | "onExtractDiagram" | "hasDrift" | "onToggleDriftDiff" |
  "isPreviewable" | "isHtmlOrSvg" | "collapsed" | "wrapped" | "onToggleWrap" |
  "hasHistory" | "onClearHistory">;

export interface CodeInteractionContext {
  getDocKey: () => string;
  getViewMode: () => ViewMode;
  onFindReferences: FindReferences;
  getF8Highlights: () => F8HighlightEntry[];
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuAction[]) => void;
  onOpenSymbolContext?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
}

interface Surface {
  language: () => string;
  anchor: () => { src: string; startLine?: number } | null;
  menu: () => MenuExtras;
  preview?: () => boolean;
  file?: boolean;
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
  private hoverFrame = 0;
  private hoverPoint: { x: number; y: number } | null = null;

  constructor(private ctx: CodeInteractionContext, private surfaceId: string, private surface: Surface) {}

  private get showingPreview() { return !!this.surface.preview?.(); }
  private get autoHoverDashboard() { return Boolean(this.surface.file && !this.surface.readOnly); }
  private get standaloneScroll() { return Boolean(this.surface.file || this.surface.readOnly); }
  private isCStyleLang() { return isCLikeLang(this.surface.language()); }

  attach(view: CMView) {
    this.cm = view;
    if (this.standaloneScroll) {
      window.addEventListener("keydown", this.onKey);
    }
    if (this.autoHoverDashboard) {
      view.scrollDOM.addEventListener("scroll", this.cancelPending);
      this.unsubscribePassive = onDismissPassivePopovers(this.cancelPending);
    }
    this.unsubscribe = subscribeCtrlHoverReset(() => {
      if (this.ctrlHoverRange || this.hoverFrame) this.clearCtrlHover(false);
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
      closeUnpinnedFloatingBitCalculator();
      hideCtrlHoverPeek();
    }
    this.unsubscribe?.();
    if (this.hoverFrame) cancelAnimationFrame(this.hoverFrame);
  }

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
      const { doc, selection } = view.state;
      const pos = point ? view.posAtCoords(point) : selection.main.from;
      if (pos == null) return;
      const line = doc.lineAt(pos);
      const text = doc.toString();
      const numeric = findCodeNumericAt(text, line.text, line.from, pos - line.from);
      const word = !numeric && this.isCStyleLang() ? identifierAt(text, pos) : null;
      const from = numeric ? line.from + numeric.start : word?.start;
      const to = numeric ? line.from + numeric.end : word && word.start + word.symbol.length;
      if (from == null || to == null || (!point && (selection.main.from !== from || selection.main.to !== to))) {
        this.target = "";
        return;
      }
      const key = from + ":" + to;
      if (this.target === key) return;
      const start = view.coordsAtPos(from);
      const end = view.coordsAtPos(to, -1);
      if (!start || !end || (point && (point.x < start.left - 2 || point.x > end.right + 2))) return;
      this.target = key;
      const result = word ? await this.lookupSymbol(word.symbol, line.number, from - line.from + 1, false) : null;
      if (!ready() || (!numeric && result?.macroEval?.numericValue == null)) return;
      closeUnpinnedFloatingBitCalculator();
      if (!canShowPeek()) return;
      this.openNumericCalculatorForRange(numeric?.parsed ?? null, from, to,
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
    const refQuery = clickedPos !== null ? this.referenceAt(clickedPos) : undefined;
    const docText = this.cm.state.doc.toString();

    const clickedLine = clickedPos !== null ? this.cm.state.doc.lineAt(clickedPos) : null;
    const includeTarget =
      clickedPos !== null &&
      clickedLine !== null &&
      !clickedInsideSel &&
      this.ctx.getViewMode() !== "write" &&
      this.isCStyleLang() &&
      Boolean(this.ctx.onOpenSymbolContext)
        ? findCodeIncludeAt(docText, clickedLine.text, clickedLine.from, clickedPos - clickedLine.from)
        : null;

    const clickedWordAtPos = (() => {
      if (clickedPos === null || includeTarget) return null;
      const li = clickedLine!;
      let s = clickedPos - li.from;
      let end = s;
      while (s > 0 && /[A-Za-z0-9_]/.test(li.text[s - 1])) s--;
      while (end < li.text.length && /[A-Za-z0-9_]/.test(li.text[end])) end++;
      const w = li.text.slice(s, end);
      return w.length >= 2 ? w : null;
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

    const inspectPos = clickedInsideSel ? sel.from : clickedPos ?? sel.head;
    const canInspectTerm = (() => {
      if (
        this.ctx.getViewMode() === "write" ||
        !this.isCStyleLang() ||
        !this.ctx.onOpenSymbolContext ||
        !term
      ) {
        return false;
      }
      const li = this.cm.state.doc.lineAt(inspectPos);
      let s = inspectPos - li.from;
      while (s > 0 && /[A-Za-z0-9_]/.test(li.text[s - 1])) s--;
      return isNavigableCodeWordAt(docText, li.text, li.from, s, term);
    })();

    const numTarget = (() => {
      if (this.showingPreview || this.ctx.getViewMode() === "write") return null;
      if (clickedInsideSel && selectedText.trim().length <= 64) {
        const parsedSel = parseNumericLiteral(selectedText.trim());
        if (parsedSel) {
          return { parsed: parsedSel, from: sel.from, to: sel.to };
        }
      }
      if (clickedPos !== null) {
        const li = this.cm.state.doc.lineAt(clickedPos);
        const hit = findCodeNumericAt(docText, li.text, li.from, clickedPos - li.from);
        if (hit) {
          return { parsed: hit.parsed, from: li.from + hit.start, to: li.from + hit.end };
        }
      } else if (hasSel && selectedText.trim().length <= 64) {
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
              clickedLine!.number,
              includeTarget.innerStart + 1
            );
          }
        : canInspectTerm
        ? (sym) => {
            const li = this.cm.state.doc.lineAt(inspectPos);
            void this.inspectSymbolInContext(sym, li.number, inspectPos - li.from + 1);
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
        if (ev.ctrlKey || ev.metaKey) {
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
          (ev.ctrlKey || ev.metaKey) &&
          ev.button === 0 &&
          this.ctx.getViewMode() !== "write"
        ) {
          const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY });
          if (pos !== null) {
            const docText = view.state.doc.toString();
            const line = view.state.doc.lineAt(pos);
            const offset = pos - line.from;
            const text = line.text;

            if (this.isCStyleLang() && this.ctx.onOpenSymbolContext) {
              const incHit = findCodeIncludeAt(docText, text, line.from, offset);
              if (incHit) {
                const cStart = view.coordsAtPos(line.from + incHit.start);
                const cEnd =
                  view.coordsAtPos(line.from + incHit.end, -1) ||
                  view.coordsAtPos(line.from + incHit.end);
                if (
                  !cStart ||
                  !cEnd ||
                  (ev.clientX >= Math.min(cStart.left, cEnd.left) - 4 &&
                    ev.clientX <= Math.max(cStart.right, cEnd.right) + 4)
                ) {
                  ev.preventDefault();
                  void this.inspectSymbolInContext(incHit.raw, line.number, incHit.innerStart + 1);
                  return true;
                }
              }

              let s = offset;
              let e = offset;
              while (s > 0 && /[A-Za-z0-9_]/.test(text[s - 1])) s--;
              while (e < text.length && /[A-Za-z0-9_]/.test(text[e])) e++;
              const word = text.slice(s, e);
              if (isNavigableCodeWordAt(docText, text, line.from, s, word)) {
                ev.preventDefault();
                void this.inspectSymbolInContext(word, line.number, s + 1);
                return true;
              }
            }

            const numHit = findCodeNumericAt(docText, text, line.from, offset);
            if (numHit) {
              const from = line.from + numHit.start;
              const to = line.from + numHit.end;
              const cStart = view.coordsAtPos(from);
              const cEnd = view.coordsAtPos(to, -1) || view.coordsAtPos(to);
              if (
                cStart &&
                cEnd &&
                ev.clientX >= Math.min(cStart.left, cEnd.left) - 2 &&
                ev.clientX <= Math.max(cStart.right, cEnd.right) + 2
              ) {
                ev.preventDefault();
                this.clearCtrlHover(false);
                this.openNumericCalculatorForRange(numHit.parsed, from, to, {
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
    if (this.hoverFrame) cancelAnimationFrame(this.hoverFrame);
    this.hoverFrame = 0;
    this.hoverPoint = null;
    if (this.ctrlHoverRange && this.cm) {
      this.ctrlHoverRange = null;
      this.cm.dispatch({ effects: setCtrlHoverEffect.of(null) });
    }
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
      scrollContainer: this.standaloneScroll ? this.cm.scrollDOM : this.cm.dom.closest(".emde-document-scroll"),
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
      const docText = this.cm.state.doc.toString();
      const line = this.cm.state.doc.lineAt(pos);
      const offset = pos - line.from;
      const text = line.text;

      if (this.isCStyleLang() && this.ctx.onOpenSymbolContext) {
        const incHit = findCodeIncludeAt(docText, text, line.from, offset);
        if (incHit) {
          const nextRange = {
            from: line.from + incHit.innerStart,
            to: line.from + incHit.innerEnd,
          };
          const cFullStart = this.cm.coordsAtPos(line.from + incHit.start);
          const cFullEnd =
            this.cm.coordsAtPos(line.from + incHit.end, -1) ||
            this.cm.coordsAtPos(line.from + incHit.end);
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
            if (
              !this.ctrlHoverRange ||
              this.ctrlHoverRange.from !== nextRange.from ||
              this.ctrlHoverRange.to !== nextRange.to
            ) {
              this.ctrlHoverRange = nextRange;
              this.cm.dispatch({ effects: setCtrlHoverEffect.of(nextRange) });
            }
            const anchor = this.surface.anchor();
            const col = incHit.innerStart + 1;
            requestCtrlHoverPeek({
              cacheKey: `inc:${this.ctx.getDocKey()}:${this.surfaceId}:${anchor?.src ?? ""}:${line.number}:${incHit.raw}`,
              anchorRect: {
                left: Math.min(cStart.left, cEnd.left),
                right: Math.max(cStart.right, cEnd.right),
                top: Math.min(cStart.top, cEnd.top),
                bottom: Math.max(cStart.bottom, cEnd.bottom),
              },
              fetchPeek: async () => {
                const res = await this.lookupSymbol(incHit.raw, line.number, col);
                return res?.peek ?? null;
              },
            });
            return;
          }
        }

        let s = offset;
        let e = offset;
        while (s > 0 && /[A-Za-z0-9_]/.test(text[s - 1])) s--;
        while (e < text.length && /[A-Za-z0-9_]/.test(text[e])) e++;
        const word = text.slice(s, e);
        if (isNavigableCodeWordAt(docText, text, line.from, s, word)) {
          const nextRange = { from: line.from + s, to: line.from + e };
          if (
            !this.ctrlHoverRange ||
            this.ctrlHoverRange.from !== nextRange.from ||
            this.ctrlHoverRange.to !== nextRange.to
          ) {
            this.ctrlHoverRange = nextRange;
            this.cm.dispatch({ effects: setCtrlHoverEffect.of(nextRange) });
          }
          const cStart = this.cm.coordsAtPos(nextRange.from);
          const cEnd = this.cm.coordsAtPos(nextRange.to);
          if (cStart && cEnd) {
            const anchor = this.surface.anchor();
            const col = s + 1;
            requestCtrlHoverPeek({
              cacheKey: `cb:${this.ctx.getDocKey()}:${this.surfaceId}:${anchor?.src ?? ""}:${line.number}:${col}:${word}`,
              anchorRect: {
                left: Math.min(cStart.left, cEnd.left),
                right: Math.max(cStart.right, cEnd.right),
                top: Math.min(cStart.top, cEnd.top),
                bottom: Math.max(cStart.bottom, cEnd.bottom),
              },
              fetchPeek: async () => {
                const res = await this.lookupSymbol(word, line.number, col);
                return res?.peek ?? null;
              },
            });
          }
          return;
        }
      }

      const numHit = findCodeNumericAt(docText, text, line.from, offset);
      if (numHit) {
        const nextRange = { from: line.from + numHit.start, to: line.from + numHit.end };
        const cStart = this.cm.coordsAtPos(nextRange.from);
        const cEnd = this.cm.coordsAtPos(nextRange.to, -1) || this.cm.coordsAtPos(nextRange.to);
        if (
          cStart &&
          cEnd &&
          x >= Math.min(cStart.left, cEnd.left) - 2 &&
          x <= Math.max(cStart.right, cEnd.right) + 2
        ) {
          if (
            !this.ctrlHoverRange ||
            this.ctrlHoverRange.from !== nextRange.from ||
            this.ctrlHoverRange.to !== nextRange.to
          ) {
            this.ctrlHoverRange = nextRange;
            this.cm.dispatch({ effects: setCtrlHoverEffect.of(nextRange) });
          }
          requestCtrlHoverPeek({
            cacheKey: `num:${numHit.parsed.raw}`,
            anchorRect: {
              left: Math.min(cStart.left, cEnd.left),
              right: Math.max(cStart.right, cEnd.right),
              top: Math.min(cStart.top, cEnd.top),
              bottom: Math.max(cStart.bottom, cEnd.bottom),
            },
            fetchPeek: async () => buildNumericLiteralPeek(numHit.parsed),
          });
          return;
        }
      }
    }
    this.clearCtrlHover(true);
  }

  private referenceAt(pos: number | null) {
    const isMarkdownCtx = Boolean(this.surface.readOnly && this.surface.language() === "markdown");
    if (pos === null || this.showingPreview || (!this.isCStyleLang() && !isMarkdownCtx) || this.ctx.getViewMode() === "write") return;
    const doc = this.cm.state.doc;
    if (!isMarkdownCtx && matchIncludeLine(doc.lineAt(pos).text)) return;
    const word = identifierAt(doc.toString(), pos);
    if (!word) return;
    if (isMarkdownCtx) return { symbol: word.symbol };
    const anchor = this.surface.anchor();
    const start = anchor?.startLine;
    const line = doc.lineAt(word.start);
    return {
      symbol: word.symbol,
      origin: anchor && start
        ? { path: anchor.src, line: start + line.number - 1, col: word.start - line.from + 1 }
        : undefined,
    };
  }

  private async lookupSymbol(
    symbolName: string,
    line: number,
    col: number,
    allowClangd = true
  ): Promise<SymbolLookupResult | null> {
    if (!this.isCStyleLang()) return null;
    const anchor = this.surface.anchor();
    const virtual = Boolean(this.surface.isVirtual?.());
    try {
      return await bridge.lookupCodeSymbol({
        symbolName,
        code: virtual ? "" : this.cm.state.doc.toString(),
        language: this.surface.language(),
        line: virtual ? undefined : line,
        col: virtual ? undefined : col,
        relPath: this.surface.file || (this.surface.readOnly && anchor?.startLine === 1) ? anchor?.src : undefined,
        anchorSrc: anchor?.src ?? null,
        anchorStartLine: anchor?.startLine ?? null,
        allowClangd: allowClangd && this.ctx.getViewMode() !== "write",
        abi: getCtrlPeekActiveAbi(),
      });
    } catch {
      return null;
    }
  }

  private async inspectSymbolInContext(symbolName: string, line: number, col: number) {
    const doc = this.cm.state.doc;
    const res = await this.lookupSymbol(symbolName, line, col);
    if (!res || this.disposed || doc !== this.cm.state.doc || this.ctx.getViewMode() === "write") return;
    if (res.definition) {
      this.ctx.onOpenSymbolContext?.(res.definition, res.macroEval);
    } else if (res.macroEval) {
      const isCliMacro =
        res.macroEval.sourceFile === "workspace / IDE -D" || res.macroEval.sourceLine == null;
      const displayRel =
        res.macroEval.sourceFile === "workspace / IDE -D"
          ? "编译参数 (-D)"
          : res.macroEval.sourceFile || "宏定义";
      const lineNo = isCliMacro ? 0 : (res.macroEval.sourceLine ?? 1);
      this.ctx.onOpenSymbolContext?.(
        {
          name: res.macroEval.name,
          kind: "macro",
          filePath: res.macroEval.sourceFile || "workspace",
          relPath: displayRel,
          startLine: lineNo,
          endLine: lineNo,
          signature: `#define ${res.macroEval.name} ${res.macroEval.rawBody}`,
          contextLines: [
            {
              lineNo,
              text: `#define ${res.macroEval.name} ${res.macroEval.rawBody}`,
              highlight: true,
            },
          ],
          sourceEngine: "tree-sitter",
        },
        res.macroEval
      );
    }
  }
}
