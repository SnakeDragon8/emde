import { RangeSetBuilder, StateEffect, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  buildDashedGuideStyle,
  findActiveScope,
  getGuidesForLine,
  scanBracketGuides,
  type BracketGuideAnalysis,
} from "@/utils/bracketGuides";

const CM_LINE_LEFT_PAD_PX = 6;
/** Above this character threshold, full-document bracket rescanning is debounced during typing. */
const LARGE_DOC_THROTTLE_CHARS = 24_000;
const LARGE_DOC_DEBOUNCE_MS = 120;

const refreshBracketGuidesEffect = StateEffect.define<null>();

function findActiveBracketPair(
  analysis: BracketGuideAnalysis,
  head: number
): { a: number; b: number } | null {
  // Check character right before caret first, then right after caret (matches VS Code / CLion feel)
  const cand = analysis.byPos.get(head - 1) ?? analysis.byPos.get(head);
  if (!cand || cand.matchPos === undefined) return null;
  return { a: cand.pos, b: cand.matchPos };
}

function buildDecorations(view: EditorView, analysis: BracketGuideAnalysis): DecorationSet {
  const doc = view.state.doc;
  const docLen = doc.length;
  const sel = view.state.selection.main;
  const focused = view.hasFocus && sel.empty;
  const head = sel.head;
  const headLine0 = focused ? doc.lineAt(head).number - 1 : -1;

  const activePair = focused ? findActiveBracketPair(analysis, head) : null;
  const activeScope = focused ? findActiveScope(analysis.scopes, head, headLine0) : null;

  // Collect all decorations sorted by `from` (required by RangeSetBuilder)
  type DecoItem = { from: number; to: number; deco: Decoration; order: number };
  const items: DecoItem[] = [];
  const decoratedLines = new Set<number>();

  const charWidthPx = view.defaultCharacterWidth;
  const defaultLineHeight = view.defaultLineHeight;
  for (const { from, to } of view.visibleRanges) {
    // 1. Vertical dashed scope guide lines on visible lines
    const firstLine = doc.lineAt(from).number;
    const lastLine = doc.lineAt(to).number;
    for (let ln = firstLine; ln <= lastLine; ln++) {
      if (decoratedLines.has(ln)) continue;
      decoratedLines.add(ln);
      const guides = getGuidesForLine(analysis.scopes, ln - 1, activeScope);
      if (guides.length > 0) {
        const lineObj = doc.line(ln);
        // When a line soft-wraps under lineWrapping, cap the guide to the first visual line height
        // so continuation text starting at column 0 is never struck through by vertical dashes.
        let maxHeightPx: number | undefined;
        if (defaultLineHeight > 0) {
          const blockHeight = view.lineBlockAt(lineObj.from).height;
          if (blockHeight > defaultLineHeight * 1.45) {
            maxHeightPx = defaultLineHeight;
          }
        }
        const st = buildDashedGuideStyle(guides, CM_LINE_LEFT_PAD_PX, charWidthPx, maxHeightPx);
        if (st) {
          const styleAttr = `background-image:${st.backgroundImage};background-position:${st.backgroundPosition};background-size:${st.backgroundSize};background-repeat:${st.backgroundRepeat};`;
          items.push({
            from: lineObj.from,
            to: lineObj.from,
            deco: Decoration.line({ attributes: { style: styleAttr } }),
            order: 0,
          });
        }
      }
    }

    // 2. Rainbow brackets & active matching pair marks inside visible range
    // Binary-search first bracket >= from
    const arr = analysis.brackets;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].pos < from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < arr.length; i++) {
      const b = arr[i];
      if (b.pos >= to || b.pos + 1 > docLen) break;
      const isActive = activePair !== null && (b.pos === activePair.a || b.pos === activePair.b);
      const cls = b.unmatched
        ? "emde-rb-unmatched"
        : isActive
          ? `emde-rb-${b.depth} emde-rb-active`
          : `emde-rb-${b.depth}`;
      items.push({
        from: b.pos,
        to: b.pos + 1,
        deco: Decoration.mark({ class: cls }),
        order: 1,
      });
    }
  }

  items.sort((x, y) => x.from - y.from || x.order - y.order || x.to - y.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const it of items) {
    builder.add(it.from, it.to, it.deco);
  }
  return builder.finish();
}

/**
 * CodeMirror 6 extension adding Rainbow Brackets (`()`, `{}`, `[]`), active bracket pair highlight,
 * and subtle dashed vertical scope guides (`虚竖线配对`) aligned to 4-space monospace columns.
 * Large files (>24 KB) debounce full rescans during typing to keep keystroke latency smooth.
 */
export function createBracketGuidesExtension(language?: string): Extension {
  return ViewPlugin.fromClass(
    class {
      analysis: BracketGuideAnalysis;
      decorations: DecorationSet;
      private lastCharWidth = 0;
      private lastClientWidth = 0;
      private rescanTimer: number | null = null;
      private stale = false;
      private destroyed = false;

      constructor(view: EditorView) {
        this.lastCharWidth = view.defaultCharacterWidth;
        this.lastClientWidth = view.dom.clientWidth;
        this.analysis = scanBracketGuides(view.state.doc.toString(), language);
        this.decorations = buildDecorations(view, this.analysis);
      }

      update(update: ViewUpdate) {
        const refreshed = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(refreshBracketGuidesEffect))
        );
        if (update.docChanged) {
          if (update.state.doc.length <= LARGE_DOC_THROTTLE_CHARS) {
            if (this.rescanTimer !== null) {
              window.clearTimeout(this.rescanTimer);
              this.rescanTimer = null;
            }
            this.stale = false;
            this.analysis = scanBracketGuides(update.state.doc.toString(), language);
          } else {
            this.stale = true;
            this.decorations = this.decorations.map(update.changes);
            if (this.rescanTimer !== null) {
              window.clearTimeout(this.rescanTimer);
            }
            const view = update.view;
            this.rescanTimer = window.setTimeout(() => {
              this.rescanTimer = null;
              if (this.destroyed || !view.dom.isConnected) return;
              this.analysis = scanBracketGuides(view.state.doc.toString(), language);
              this.stale = false;
              view.dispatch({ effects: refreshBracketGuidesEffect.of(null) });
            }, LARGE_DOC_DEBOUNCE_MS);
            return;
          }
        }
        const charWidthChanged =
          Math.abs(update.view.defaultCharacterWidth - this.lastCharWidth) > 0.01;
        const clientWidthChanged =
          Math.abs(update.view.dom.clientWidth - this.lastClientWidth) >= 2;
        if (
          !this.stale &&
          (refreshed ||
            update.docChanged ||
            update.viewportChanged ||
            update.selectionSet ||
            update.focusChanged ||
            (update.geometryChanged && (charWidthChanged || clientWidthChanged)))
        ) {
          this.lastCharWidth = update.view.defaultCharacterWidth;
          this.lastClientWidth = update.view.dom.clientWidth;
          this.decorations = buildDecorations(update.view, this.analysis);
        }
      }

      destroy() {
        this.destroyed = true;
        if (this.rescanTimer !== null) {
          window.clearTimeout(this.rescanTimer);
          this.rescanTimer = null;
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    }
  );
}
