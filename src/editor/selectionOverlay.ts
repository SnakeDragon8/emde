import { NodeSelection, Plugin, PluginKey } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

const selectionOverlayKey = new PluginKey("emde-selection-overlay");

interface RawRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  isText: boolean;
}

interface SelectionBand {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MAX_INLINE_GAP_PX = 28;
const MAX_POOL_SIZE = 64;

function isInsideExcludedEditor(node: Node | null): boolean {
  if (!node) return false;
  const el = node instanceof HTMLElement ? node : node.parentElement;
  if (!el) return false;
  return Boolean(
    el.closest(".cm-editor, .emde-math-edit-wrap, .emde-fm-editor, textarea, input")
  );
}

function isExcludedBlockElement(el: HTMLElement): boolean {
  return (
    el.classList.contains("cm-editor") ||
    el.classList.contains("emde-codeblock-wrapper") ||
    el.classList.contains("emde-math-block") ||
    el.classList.contains("emde-diagram-embed") ||
    el.classList.contains("emde-fm-bar") ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "INPUT"
  );
}

function isInlineAtomElement(el: HTMLElement): boolean {
  return (
    el.classList.contains("emde-math-inline") ||
    el.classList.contains("emde-inline-image")
  );
}

/** Advance in document order to the first node strictly AFTER `node`'s subtree within `root`. */
function nextAfterSubtree(node: Node, root: Node): Node | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nextSibling) return cur.nextSibling;
    cur = cur.parentNode;
  }
  return null;
}

/** Advance in document order (entering children when `enterChildren` is true) bounded by `root`. */
function nextInTree(node: Node, root: Node, enterChildren: boolean): Node | null {
  if (enterChildren && node.firstChild) return node.firstChild;
  return nextAfterSubtree(node, root);
}

/** Resolve the first DOM node at or after the start boundary of `range` within `root`. */
function resolveStartNode(range: Range, root: Node): Node | null {
  const sc = range.startContainer;
  if (sc.nodeType === Node.TEXT_NODE) {
    // If start lies inside an inline atom (e.g. KaTeX internal text), lift to the atom element.
    const atom = sc.parentElement?.closest(".emde-math-inline, .emde-inline-image");
    return atom && root.contains(atom) ? atom : sc;
  }
  if (range.startOffset < sc.childNodes.length) {
    return sc.childNodes[range.startOffset];
  }
  return nextAfterSubtree(sc, root);
}

/**
 * Resolve the exclusive stop node (if any) or check whether `cur` lies strictly past `range`'s end.
 * Keeps cross-paragraph drag selection strictly O(selected nodes) instead of O(entire document).
 */
function isPastRangeEnd(cur: Node, range: Range): boolean {
  const ec = range.endContainer;
  if (ec.nodeType === Node.ELEMENT_NODE) {
    if (range.endOffset === 0) {
      if (cur === ec) return true;
      return Boolean(ec.compareDocumentPosition(cur) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    if (range.endOffset < ec.childNodes.length) {
      const stopNode = ec.childNodes[range.endOffset];
      if (cur === stopNode) return true;
      return Boolean(stopNode.compareDocumentPosition(cur) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    // endOffset === ec.childNodes.length: everything inside `ec` is included; stop once past `ec`.
    if (cur === ec || ec.contains(cur)) return false;
    return Boolean(ec.compareDocumentPosition(cur) & Node.DOCUMENT_POSITION_FOLLOWING);
  }
  // Text node endContainer: stop strictly after `ec`
  if (cur === ec) return false;
  return Boolean(ec.compareDocumentPosition(cur) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/**
 * Collects exact leaf client rects (Text runs + inline atom nodes) intersecting `range`,
 * skipping internal DOM trees of non-editable atoms (such as KaTeX's nested spans)
 * and never capturing block wrapper containers.
 * Strictly O(selection) by starting at `range.startContainer` and halting past `range.endContainer`.
 */
export function collectRangeLeafRects(
  viewDom: HTMLElement,
  range: Range,
  coveredAtoms: Set<HTMLElement>
): RawRect[] {
  const rects: RawRect[] = [];
  const root =
    range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentNode || viewDom;

  // Cache uniform inline-code horizontal padding once per pass (eliminates per-node getComputedStyle).
  let cachedInlinePad: { left: number; right: number } | null = null;
  const getInlineCodePad = (inlineBox: HTMLElement | null): { left: number; right: number } => {
    if (!inlineBox) return { left: 0, right: 0 };
    if (!cachedInlinePad) {
      const cs = getComputedStyle(inlineBox);
      cachedInlinePad = {
        left: parseFloat(cs.paddingLeft) || 0,
        right: parseFloat(cs.paddingRight) || 0,
      };
    }
    return cachedInlinePad;
  };

  // Fast path: selection strictly within a single Text node
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    if (!isInsideExcludedEditor(range.startContainer)) {
      const textNode = range.startContainer as Text;
      const inlineBox = textNode.parentElement?.closest("code.emde-inline-code") as HTMLElement | null;
      const pad = getInlineCodePad(inlineBox);
      const len = textNode.data.length;
      const subRects = Array.from(range.getClientRects()).filter(
        (r) => r.width > 0.5 && r.height > 0.5
      );
      for (let i = 0; i < subRects.length; i++) {
        const r = subRects[i];
        const addL = i === 0 ? (range.startOffset === 0 ? pad.left : 0) : pad.left;
        const addR = i === subRects.length - 1 ? (range.endOffset === len ? pad.right : 0) : pad.right;
        rects.push({
          left: r.left - addL,
          right: r.right + addR,
          top: r.top,
          bottom: r.bottom,
          isText: true,
        });
      }
    }
    return rects;
  }

  const subRange = document.createRange();
  let cur: Node | null = resolveStartNode(range, root);

  while (cur) {
    if (isPastRangeEnd(cur, range)) {
      break;
    }

    if (cur.nodeType === Node.ELEMENT_NODE) {
      const el = cur as HTMLElement;
      if (isExcludedBlockElement(el)) {
        cur = nextAfterSubtree(el, root);
        continue;
      }
      if (isInlineAtomElement(el)) {
        let intersects = false;
        try {
          intersects = range.intersectsNode(el);
        } catch {
          intersects = false;
        }
        if (intersects) {
          coveredAtoms.add(el);
          const r = el.getBoundingClientRect();
          if (r.width > 0.5 && r.height > 0.5) {
            rects.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, isText: false });
          }
        }
        // Treat inline atom as indivisible — never descend into KaTeX internals
        cur = nextAfterSubtree(el, root);
        continue;
      }
      if (el.getAttribute("contenteditable") === "false") {
        cur = nextAfterSubtree(el, root);
        continue;
      }
      cur = nextInTree(el, root, true);
      continue;
    }

    if (cur.nodeType === Node.TEXT_NODE) {
      const textNode = cur as Text;
      const len = textNode.data.length;
      if (len > 0 && !textNode.parentElement?.closest('[contenteditable="false"]')) {
        let intersects = false;
        try {
          intersects = range.intersectsNode(textNode);
        } catch {
          intersects = false;
        }
        if (intersects) {
          const startOff = textNode === range.startContainer ? range.startOffset : 0;
          const endOff = textNode === range.endContainer ? range.endOffset : len;
          if (endOff > startOff) {
            subRange.setStart(textNode, startOff);
            subRange.setEnd(textNode, endOff);
            const inlineBox = textNode.parentElement?.closest("code.emde-inline-code") as HTMLElement | null;
            const pad = getInlineCodePad(inlineBox);
            const subRects = Array.from(subRange.getClientRects()).filter(
              (r) => r.width > 0.5 && r.height > 0.5
            );
            for (let i = 0; i < subRects.length; i++) {
              const r = subRects[i];
              const addL = i === 0 ? (startOff === 0 ? pad.left : 0) : pad.left;
              const addR = i === subRects.length - 1 ? (endOff === len ? pad.right : 0) : pad.right;
              rects.push({
                left: r.left - addL,
                right: r.right + addR,
                top: r.top,
                bottom: r.bottom,
                isText: true,
              });
            }
          }
        }
      }
      if (textNode === range.endContainer) {
        break;
      }
    }

    cur = nextAfterSubtree(cur, root);
  }

  return rects;
}

/**
 * Groups leaf rects into visual lines and merges horizontal inline gaps (such as
 * inline `<code>` padding/border, inline math edges, links, badges) into smooth,
 * uniform-height continuous selection ribbons.
 */
function mergeIntoLineBands(rects: RawRect[], originLeft: number, originTop: number): SelectionBand[] {
  if (rects.length === 0) return [];

  interface LineBucket {
    midY: number;
    avgH: number;
    items: RawRect[];
  }

  const lines: LineBucket[] = [];
  for (const r of rects) {
    const h = r.bottom - r.top;
    const midY = (r.top + r.bottom) / 2;
    let target: LineBucket | null = null;
    for (const line of lines) {
      const tol = Math.max(line.avgH, h) * 0.55;
      if (Math.abs(midY - line.midY) <= tol) {
        target = line;
        break;
      }
    }
    if (target) {
      target.items.push(r);
      const n = target.items.length;
      target.midY = (target.midY * (n - 1) + midY) / n;
      target.avgH = (target.avgH * (n - 1) + h) / n;
    } else {
      lines.push({ midY, avgH: h, items: [r] });
    }
  }

  const bands: SelectionBand[] = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.left - b.left);

    // Derive uniform optical top/bottom from prose text rects + 2px vertical breathing cushion
    // so inline code pills, subscripts, and tall glyphs sit comfortably inside the selection band.
    const textItems = line.items.filter((i) => i.isText);
    const refItems = textItems.length > 0 ? textItems : line.items;
    let bandTop = Infinity;
    let bandBottom = -Infinity;
    for (const item of refItems) {
      if (item.top < bandTop) bandTop = item.top;
      if (item.bottom > bandBottom) bandBottom = item.bottom;
    }
    const vPad = 2;
    bandTop -= vPad;
    bandBottom += vPad;

    // Merge contiguous horizontal segments across inline padding/border/margin cracks (<= 28px)
    let curLeft = line.items[0].left;
    let curRight = line.items[0].right;

    for (let i = 1; i < line.items.length; i++) {
      const next = line.items[i];
      if (next.left - curRight <= MAX_INLINE_GAP_PX) {
        if (next.right > curRight) curRight = next.right;
      } else {
        bands.push({
          left: curLeft - originLeft,
          top: bandTop - originTop,
          width: Math.max(2, curRight - curLeft),
          height: Math.max(12, bandBottom - bandTop),
        });
        curLeft = next.left;
        curRight = next.right;
      }
    }

    bands.push({
      left: curLeft - originLeft,
      top: bandTop - originTop,
      width: Math.max(2, curRight - curLeft),
      height: Math.max(12, bandBottom - bandTop),
    });
  }

  return bands;
}

/**
 * Custom line-continuous ProseMirror selection renderer (analogous to CodeMirror 6 `drawSelection()`).
 * Renders seamless, uniform-height translucent selection ribbons behind prose, inline math,
 * inline code, links, and any future inline widgets — eliminating browser `::selection` cracks
 * and vertical height steps at the architectural layer.
 */
export function createSelectionOverlayPlugin(surfaceEl: HTMLElement): Plugin {
  return new Plugin({
    key: selectionOverlayKey,
    view(editorView: EditorView) {
      const layer = document.createElement("div");
      layer.className = "emde-pm-selection-layer";
      layer.setAttribute("aria-hidden", "true");
      surfaceEl.insertBefore(layer, surfaceEl.firstChild);

      const pool: HTMLDivElement[] = [];
      let activeAtoms = new Set<HTMLElement>();
      let rafId: number | null = null;

      const syncAtomClasses = (nextAtoms: Set<HTMLElement>) => {
        for (const el of activeAtoms) {
          if (!nextAtoms.has(el)) {
            el.classList.remove("is-range-selected");
          }
        }
        for (const el of nextAtoms) {
          if (!activeAtoms.has(el)) {
            el.classList.add("is-range-selected");
          }
        }
        activeAtoms = nextAtoms;
      };

      const clearLayer = () => {
        while (pool.length > MAX_POOL_SIZE) {
          pool.pop()?.remove();
        }
        for (const el of pool) {
          el.style.display = "none";
        }
        if (activeAtoms.size > 0) {
          syncAtomClasses(new Set());
        }
      };

      const paint = () => {
        rafId = null;
        // Single-clicked atom nodes (inline/block math) render their own crisp focus ring
        // and only acquire a fill after explicit Copy — never paint a range selection behind them.
        if (editorView.state.selection instanceof NodeSelection) {
          clearLayer();
          return;
        }

        const activeEl = document.activeElement;
        const hasEditorOrBubbleFocus =
          editorView.hasFocus() || Boolean(activeEl?.closest(".emde-selection-bubble"));
        if (!hasEditorOrBubbleFocus) {
          clearLayer();
          return;
        }

        const domSel = window.getSelection();
        if (
          !domSel ||
          domSel.isCollapsed ||
          domSel.rangeCount === 0 ||
          !domSel.anchorNode ||
          !domSel.focusNode ||
          !editorView.dom.contains(domSel.anchorNode) ||
          !editorView.dom.contains(domSel.focusNode) ||
          isInsideExcludedEditor(domSel.anchorNode) ||
          isInsideExcludedEditor(domSel.focusNode)
        ) {
          clearLayer();
          return;
        }

        const range = domSel.getRangeAt(0);
        const nextAtoms = new Set<HTMLElement>();
        const leafRects = collectRangeLeafRects(editorView.dom, range, nextAtoms);
        syncAtomClasses(nextAtoms);
        if (leafRects.length === 0) {
          clearLayer();
          return;
        }

        const surfaceRect = surfaceEl.getBoundingClientRect();
        const bands = mergeIntoLineBands(leafRects, surfaceRect.left, surfaceRect.top);

        for (let i = 0; i < bands.length; i++) {
          let rectEl = pool[i];
          if (!rectEl) {
            rectEl = document.createElement("div");
            rectEl.className = "emde-pm-sel-rect";
            layer.appendChild(rectEl);
            pool.push(rectEl);
          }
          const b = bands[i];
          rectEl.style.display = "block";
          rectEl.style.transform = `translate3d(${b.left}px, ${b.top}px, 0)`;
          rectEl.style.width = `${b.width}px`;
          rectEl.style.height = `${b.height}px`;
        }
        for (let i = bands.length; i < pool.length; i++) {
          pool[i].style.display = "none";
        }
      };

      const schedulePaint = () => {
        if (rafId !== null) return;
        rafId = window.requestAnimationFrame(paint);
      };

      const onFocusChange = () => schedulePaint();
      document.addEventListener("selectionchange", schedulePaint);
      editorView.dom.addEventListener("focus", onFocusChange);
      editorView.dom.addEventListener("blur", onFocusChange);
      window.addEventListener("resize", schedulePaint, { passive: true });

      const ro = new ResizeObserver(schedulePaint);
      ro.observe(surfaceEl);

      return {
        update() {
          schedulePaint();
        },
        destroy() {
          if (rafId !== null) window.cancelAnimationFrame(rafId);
          clearLayer();
          document.removeEventListener("selectionchange", schedulePaint);
          editorView.dom.removeEventListener("focus", onFocusChange);
          editorView.dom.removeEventListener("blur", onFocusChange);
          window.removeEventListener("resize", schedulePaint);
          ro.disconnect();
          layer.remove();
        },
      };
    },
  });
}
