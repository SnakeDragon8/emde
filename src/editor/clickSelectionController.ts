import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { EMDE_MULTICLICK_MS } from "@/utils/motion";

let zhWordSegmenter: Intl.Segmenter | null = null;
function getWordSegmenter(): Intl.Segmenter | null {
  if (zhWordSegmenter) return zhWordSegmenter;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    zhWordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
  }
  return zhWordSegmenter;
}

/** Deterministic word boundary detection for double-click (technical tokens + CJK words). */
export function findWordBoundsAt(text: string, rawOffset: number): [number, number] {
  if (!text) return [0, 0];
  const offset = Math.max(0, Math.min(rawOffset, text.length - 1));
  const isIdent = (ch: string) => /[A-Za-z0-9_]/.test(ch);

  // Keep technical identifiers / hex / numbers intact (STM32F4, UART_Init, 0x02D9, 115200)
  const pivot = isIdent(text[offset])
    ? offset
    : offset > 0 && isIdent(text[offset - 1])
      ? offset - 1
      : -1;
  if (pivot >= 0) {
    let s = pivot;
    let e = pivot + 1;
    while (s > 0 && isIdent(text[s - 1])) s--;
    while (e < text.length && isIdent(text[e])) e++;
    return [s, e];
  }

  // Predictable Chinese/CJK word segmentation
  const seg = getWordSegmenter();
  if (seg) {
    for (const part of seg.segment(text)) {
      const start = part.index;
      const end = start + part.segment.length;
      if (offset >= start && offset < end) {
        return [start, end];
      }
    }
  }

  return [offset, Math.min(offset + 1, text.length)];
}

export interface ClickCadenceState {
  count: number;
  time: number;
  x: number;
  y: number;
}

export interface ProseClickResult {
  handled: boolean;
  manualDragAnchor: number | null;
}

/**
 * Deterministic single / double / triple-click handler for ProseMirror prose text.
 * Enforces a crisp `EMDE_MULTICLICK_MS` cadence so delayed clicks never misfire,
 * double-click selects whole words/identifiers cleanly, triple-click selects the paragraph,
 * and dragging from an unfocused editor or inside an existing selection always works on try #1.
 */
export function handleProseMouseDown(
  view: EditorView,
  event: MouseEvent,
  state: ClickCadenceState
): ProseClickResult {
  const target = event.target as HTMLElement;
  const isProseTarget =
    event.button === 0 &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !target.closest(
      ".emde-codeblock-wrapper, .emde-math-block, .emde-math-inline, .emde-diagram-embed, .emde-fm-bar, button, input, textarea, a"
    );

  if (!isProseTarget) {
    return { handled: false, manualDragAnchor: null };
  }

  const now = Date.now();
  const dt = now - state.time;
  const dist = Math.hypot(event.clientX - state.x, event.clientY - state.y);
  const count = dt <= EMDE_MULTICLICK_MS && dist <= 6 ? (state.count % 3) + 1 : 1;
  state.count = count;
  state.time = now;
  state.x = event.clientX;
  state.y = event.clientY;

  const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!coords) {
    return { handled: false, manualDragAnchor: null };
  }

  const $pos = view.state.doc.resolve(coords.pos);
  if (!$pos.parent.isTextblock) {
    return { handled: false, manualDragAnchor: null };
  }

  if (count === 2) {
    const blockStart = $pos.start();
    const blockText = $pos.parent.textBetween(0, $pos.parent.content.size, "\uFFFC", "\uFFFC");
    const [wStart, wEnd] = findWordBoundsAt(blockText, $pos.parentOffset);
    const from = blockStart + wStart;
    const to = blockStart + wEnd;
    if (to > from) {
      event.preventDefault();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
      view.focus();
      return { handled: true, manualDragAnchor: null };
    }
  } else if (count === 3) {
    const from = $pos.start();
    const to = $pos.end();
    if (to > from) {
      event.preventDefault();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
      view.focus();
      return { handled: true, manualDragAnchor: null };
    }
  } else {
    const sel = view.state.selection;
    const clickedInsideSel = !sel.empty && coords.pos >= sel.from && coords.pos <= sel.to;
    if (!view.hasFocus() || event.detail >= 2 || clickedInsideSel) {
      event.preventDefault();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, coords.pos)));
      view.focus();
      return { handled: true, manualDragAnchor: coords.pos };
    }
  }

  return { handled: false, manualDragAnchor: null };
}
