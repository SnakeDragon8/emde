import type { Node as PMNode } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import {
  bindNativeTextInputGuards,
  isolateAtomNodeView,
} from "@/editor/nodeViewGuards";
import { clearChipSelection, copyChipAtPos } from "@/editor/chipSelectionPlugin";
import {
  ICON_CHECK_12,
  ICON_COPY_13,
  copyWithInlineFeedback,
  flashCopyFeedback,
  resetCopyFeedback,
} from "@/utils/icons";
import { inputCaretController } from "@/utils/inputCaretController";
import { renderLatexHighlightedInto } from "@/utils/latexHighlight";
import { registerBlockingOverlay } from "@/utils/overlayBus";

type Katex = typeof import("katex").default;
let katex: Katex | undefined;
let loading: Promise<void> | undefined;

// P1-F4: Cross-tab bounded LRU KaTeX HTML cache (survives tab evictions & reopenings)
const MAX_MATH_HTML_CACHE = 512;
const globalMathHtmlCache = new Map<string, string>();

// Shared lazy block-math IntersectionObserver + eager budget per EditorView
const EAGER_MATH_BLOCKS_PER_VIEW = 12;
const blockMathCountByView = new WeakMap<EditorView, number>();
const lazyMathViewsByDom = new WeakMap<Element, MathNodeView>();
const activeLazyMathViews = new Set<MathNodeView>();
let lazyMathObserver: IntersectionObserver | null = null;
let printFlushBound = false;

function onBeforePrintFlushMath() {
  for (const mv of Array.from(activeLazyMathViews)) {
    mv.hydrateNow();
  }
}

function ensureLazyMathObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === "undefined") return null;
  if (!lazyMathObserver) {
    lazyMathObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            lazyMathViewsByDom.get(entry.target)?.hydrateNow();
          }
        }
      },
      { rootMargin: "600px 0px" }
    );
  }
  if (!printFlushBound && typeof window !== "undefined") {
    printFlushBound = true;
    window.addEventListener("beforeprint", onBeforePrintFlushMath);
  }
  return lazyMathObserver;
}

function loadKatex() {
  return (loading ??= Promise.all([
    import("katex"),
    import("katex/dist/katex.min.css"),
    import("@fontsource/ibm-plex-sans/latin-400.css"),
    import("@fontsource/ibm-plex-sans/latin-400-italic.css"),
    import("@fontsource/ibm-plex-sans/latin-600.css"),
    import("@fontsource/ibm-plex-sans/greek-400.css"),
    import("@fontsource/ibm-plex-sans/greek-400-italic.css"),
    import("@fontsource/ibm-plex-sans/greek-600.css"),
  ])
    .then(([module]) => {
      katex = module.default;
    })
    .catch(() => {
      loading = undefined;
    }));
}

export function prepareMath(markdown: string) {
  if (!katex && markdown.includes("$")) return loadKatex();
}

/**
 * Zero-Reflow Math NodeView (Inline & Block LaTeX):
 * - Keeps the rendered KaTeX formula IN PLACE in the document flow while editing,
 *   so surrounding prose/formulas (`a ∈ (0, 1)`) NEVER wrap, jump, or shift by even 1px!
 * - Mounts a frosted-glass `position: fixed` editor popover right below (or above) the formula,
 *   with live in-context KaTeX rendering as you type.
 */
export class MathNodeView implements NodeView {
  dom: HTMLElement;
  private renderHost: HTMLElement;
  private node: PMNode;
  private view: EditorView;
  private getPos: () => number | undefined;
  private isBlock: boolean;
  private editing = false;
  private deferredHydration = false;
  private blockCopyBtn: HTMLButtonElement | null = null;
  private popoverEl: HTMLDivElement | null = null;
  private cleanupEditListeners: (() => void) | null = null;

  constructor(node: PMNode, view: EditorView, getPos: () => number | undefined, isBlock: boolean) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.isBlock = isBlock;

    this.dom = document.createElement(isBlock ? "div" : "span");
    this.dom.className = isBlock ? "emde-math-block" : "emde-math-inline";
    isolateAtomNodeView(this.dom, () => this.editing);

    if (isBlock) {
      this.renderHost = document.createElement("div");
      this.renderHost.className = "emde-math-render";
      this.dom.appendChild(this.renderHost);

      // Independent block math matches CodeBlock's quiet top-right hover copy corner
      const actions = document.createElement("div");
      actions.className = "emde-math-block-actions";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "emde-tb-icon-btn";
      copyBtn.setAttribute("data-testid", "math-block-copy-btn");
      copyBtn.setAttribute("aria-label", "复制");
      copyBtn.title = "复制";
      copyBtn.innerHTML = ICON_COPY_13;
      this.blockCopyBtn = copyBtn;
      copyBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      copyBtn.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      copyBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const pos = this.getPos();
        if (pos !== undefined && copyChipAtPos(this.view, pos)) {
          return;
        }
        const latex = String(this.node.attrs.latex || "").trim();
        copyWithInlineFeedback(`$$\n${latex}\n$$`, copyBtn, copyBtn, 13);
      });
      this.dom.addEventListener("emde-chip-copied", () => {
        flashCopyFeedback(copyBtn, copyBtn, 13);
      });
      actions.appendChild(copyBtn);
      this.dom.appendChild(actions);
    } else {
      this.renderHost = this.dom;
    }

    this.dom.addEventListener("mousedown", (e) => {
      if (this.editing) return;
      if ((e.target as HTMLElement).closest(".emde-math-block-actions")) return;
      if (e.button === 0 && e.detail >= 2) {
        // Intercept double-click BEFORE ProseMirror/Chromium snaps word-selection to adjacent prose (`:` / `,`)
        e.preventDefault();
        e.stopPropagation();
        this.enterEdit();
      }
    });

    this.dom.addEventListener("dblclick", (e) => {
      if (this.editing) return;
      if ((e.target as HTMLElement).closest(".emde-math-block-actions")) return;
      e.preventDefault();
      e.stopPropagation();
      this.enterEdit();
    });

    this.dom.addEventListener("emde-open-edit", () => {
      if (!this.editing) this.enterEdit();
    });

    const latex = String(this.node.attrs.latex || "");
    if (isBlock) {
      const seen = (blockMathCountByView.get(this.view) ?? 0) + 1;
      blockMathCountByView.set(this.view, seen);
      const obs = seen > EAGER_MATH_BLOCKS_PER_VIEW ? ensureLazyMathObserver() : null;
      if (obs) {
        this.deferredHydration = true;
        this.renderHost.textContent = latex.trim() || "…";
        lazyMathViewsByDom.set(this.dom, this);
        activeLazyMathViews.add(this);
        obs.observe(this.dom);
      } else {
        this.renderMath(latex);
      }
    } else {
      this.renderMath(latex);
    }
  }

  public hydrateNow(): void {
    if (!this.deferredHydration) return;
    this.deferredHydration = false;
    lazyMathObserver?.unobserve(this.dom);
    lazyMathViewsByDom.delete(this.dom);
    activeLazyMathViews.delete(this);
    this.renderMath(String(this.node.attrs.latex || ""));
  }

  selectNode(): void {
    this.dom.draggable = false;
    this.hydrateNow();
    if (!this.editing) {
      this.dom.classList.add("ProseMirror-selectednode");
    }
  }

  deselectNode(): void {
    this.dom.draggable = false;
    this.dom.classList.remove("ProseMirror-selectednode");
    if (this.blockCopyBtn) {
      resetCopyFeedback(this.blockCopyBtn, this.blockCopyBtn, 13);
    }
  }

  private teardownEditPopover() {
    if (this.cleanupEditListeners) {
      this.cleanupEditListeners();
      this.cleanupEditListeners = null;
    }
    if (this.popoverEl) {
      this.popoverEl.remove();
      this.popoverEl = null;
    }
    this.editing = false;
    this.dom.classList.remove("is-editing");
  }

  private renderVersion = 0;
  private renderMath(latex: string) {
    const version = ++this.renderVersion;
    const trimmed = latex.trim();
    if (!trimmed) {
      this.renderHost.textContent = "…";
      return;
    }
    if (!katex) {
      this.renderHost.textContent = latex;
      void loadKatex().then(() => {
        if (katex && version === this.renderVersion) this.renderMath(latex);
      });
      return;
    }
    try {
      const key = (this.isBlock ? "b" : "i") + trimmed;
      let html = globalMathHtmlCache.get(key);
      if (html !== undefined) {
        // Touch LRU order
        globalMathHtmlCache.delete(key);
        globalMathHtmlCache.set(key, html);
      } else {
        html = katex.renderToString(trimmed, { displayMode: this.isBlock, throwOnError: false });
        if (key.length + html.length <= 8192) {
          if (globalMathHtmlCache.size >= MAX_MATH_HTML_CACHE) {
            const oldest = globalMathHtmlCache.keys().next().value;
            if (oldest !== undefined) globalMathHtmlCache.delete(oldest);
          }
          globalMathHtmlCache.set(key, html);
        }
      }
      this.renderHost.innerHTML = html;
    } catch {
      this.renderHost.textContent = latex;
    }
  }

  private positionPopover(popover: HTMLDivElement) {
    const rect = this.dom.getBoundingClientRect();
    const w = popover.offsetWidth;
    const h = popover.offsetHeight;
    const x = this.isBlock ? rect.left + (rect.width - w) / 2 : rect.left;
    const bottomLimit = window.innerHeight - 12 - h;
    const below = rect.bottom + 8;
    const above = rect.top - 8 - h;
    const y = below <= bottomLimit || above < 46 ? below : above;
    popover.style.left = `${Math.max(12, Math.min(x, window.innerWidth - w - 12))}px`;
    popover.style.top = `${Math.max(46, Math.min(y, bottomLimit))}px`;
  }

  private enterEdit() {
    if (this.editing || !this.view.editable) return;
    this.hydrateNow();
    this.editing = true;
    this.dom.draggable = false;
    this.dom.classList.remove("ProseMirror-selectednode", "emde-chip-selected", "emde-chip-copied");
    clearChipSelection(this.view);
    this.dom.classList.add("is-editing");

    let cancelEdit: (() => void) | null = null;
    const releaseOverlay = registerBlockingOverlay("math-editor", {
      onEscape: () => cancelEdit?.(),
    });
    const rawLatex = String(this.node.attrs.latex || "");

    const popover = document.createElement("div");
    popover.className = this.isBlock
      ? "emde-math-popover emde-math-popover-block"
      : "emde-math-popover emde-math-popover-inline";
    popover.setAttribute("data-testid", "math-editor-popover");
    popover.addEventListener("mousedown", (ev) => ev.stopPropagation());

    const inputWrap = document.createElement("div");
    inputWrap.className = this.isBlock
      ? "emde-math-input-wrap is-block"
      : "emde-math-input-wrap is-inline";

    const hlClip = document.createElement("div");
    hlClip.className = "emde-math-hl-clip";
    hlClip.setAttribute("aria-hidden", "true");
    hlClip.setAttribute("data-testid", "math-editor-highlight");

    const hlContent = document.createElement("div");
    hlContent.className = "emde-math-hl-content";
    hlClip.appendChild(hlContent);

    const input = document.createElement(this.isBlock ? "textarea" : "input");
    input.setAttribute("aria-label", "LaTeX");
    input.className = this.isBlock ? "emde-math-editor-block" : "emde-math-editor-inline";
    input.value = rawLatex;
    input.placeholder = "输入 LaTeX 公式…";
    input.spellcheck = false;
    bindNativeTextInputGuards(popover, input);
    inputWrap.append(hlClip, input);
    inputWrap.addEventListener("mousedown", (ev) => {
      if (ev.target === inputWrap) {
        ev.preventDefault();
        input.focus({ preventScroll: true });
      }
    });

    const syncHighlightScroll = () => {
      if (this.isBlock && input.clientWidth > 0) {
        hlClip.style.width = `${input.clientWidth}px`;
      }
      hlContent.style.transform = `translate3d(${-input.scrollLeft}px, ${-input.scrollTop}px, 0)`;
    };
    const syncHighlight = () => {
      renderLatexHighlightedInto(hlContent, input.value);
      syncHighlightScroll();
    };
    syncHighlight();

    let finished = false;
    const commit = (refocusEditor = false) => {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      const pos = this.getPos();
      this.teardownEditPopover();
      let tr = pos !== undefined ? this.view.state.tr : null;
      if (tr && pos !== undefined && next !== rawLatex) {
        tr = tr.setNodeMarkup(pos, undefined, {
          ...this.node.attrs,
          latex: next,
        });
      }
      if (refocusEditor && tr && pos !== undefined) {
        const afterPos = pos + this.node.nodeSize;
        if (this.isBlock) {
          const nextNode = tr.doc.nodeAt(afterPos);
          if (nextNode && nextNode.isTextblock) {
            tr = tr.setSelection(TextSelection.create(tr.doc, afterPos + 1));
          } else {
            const paraType = this.view.state.schema.nodes.paragraph;
            if (paraType) {
              tr = tr.insert(afterPos, paraType.create());
              tr = tr.setSelection(TextSelection.create(tr.doc, afterPos + 1));
            }
          }
        } else {
          tr = tr.setSelection(
            TextSelection.create(tr.doc, Math.min(afterPos, tr.doc.content.size))
          );
        }
        tr = tr.scrollIntoView();
      }
      if (tr && (tr.docChanged || tr.selectionSet)) {
        this.view.dispatch(tr);
      }
      this.renderMath(next);
      if (refocusEditor) {
        this.view.focus();
      }
    };

    const cancel = () => {
      if (finished) return;
      finished = true;
      this.teardownEditPopover();
      this.renderMath(rawLatex);
      this.view.focus();
    };

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "emde-tb-icon-btn emde-math-edit-copy";
    copyBtn.setAttribute("data-testid", "math-editor-copy-btn");
    copyBtn.setAttribute("aria-label", "复制");
    copyBtn.title = "复制";
    copyBtn.innerHTML = ICON_COPY_13;
    copyBtn.addEventListener("mousedown", (e) => {
      // Keep focus and caret locked inside the LaTeX input when copying
      e.preventDefault();
      e.stopPropagation();
    });
    copyBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      copyWithInlineFeedback(input.value, copyBtn, copyBtn, 13);
    });

    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "emde-math-done-btn";
    doneBtn.innerHTML = `${ICON_CHECK_12}<span>完成</span>`;
    doneBtn.setAttribute("aria-label", "完成");
    doneBtn.addEventListener("mousedown", (e) => e.preventDefault());
    doneBtn.addEventListener("click", () => commit(true));

    const resize = document.createElement("span");
    resize.className = "emde-math-resize";
    resize.setAttribute("aria-hidden", "true");
    const tools = document.createElement("div");
    tools.className = "emde-math-tools";
    tools.append(copyBtn, doneBtn);
    popover.append(inputWrap, tools, resize);
    if (this.isBlock) {
      const lines = rawLatex.split("\n").length;
      popover.style.height = `${Math.max(176, Math.min(360, lines * 27 + 52))}px`;
    }

    // Preserve the original KaTeX box (including the inline baseline). Only
    // the preview layer changes size while typing, never the document flow.
    const original = this.renderHost;
    const preview = document.createElement(this.isBlock ? "div" : "span");
    preview.className = "emde-math-live";
    input.addEventListener("input", (ev) => {
      syncHighlight();
      if ((ev as InputEvent).isComposing) return;
      if (this.renderHost === original) {
        original.classList.add("has-math-preview");
        original.appendChild(preview);
        this.renderHost = preview;
      }
      this.renderMath(input.value);
    });
    input.addEventListener("scroll", syncHighlightScroll, { passive: true });
    input.addEventListener("compositionupdate", syncHighlight);
    input.addEventListener("compositionend", syncHighlight);
    if (!this.isBlock) {
      input.addEventListener("keyup", syncHighlightScroll);
      input.addEventListener("mouseup", syncHighlightScroll);
      input.addEventListener("select", syncHighlightScroll);
    }

    let drag: { id: number; x: number; y: number; rect: DOMRect } | null = null;
    resize.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || !ev.isPrimary) return;
      ev.preventDefault();
      ev.stopPropagation();
      resize.setPointerCapture(ev.pointerId);
      drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, rect: popover.getBoundingClientRect() };
    });
    const resizeTo = (ev: PointerEvent) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const { rect, x, y } = drag;
      const width = Math.min(window.innerWidth - 24, Math.max(260, rect.width + ev.clientX - x));
      const height = Math.min(window.innerHeight - 58,
        Math.max(this.isBlock ? 108 : 48, rect.height + ev.clientY - y));
      // Keep the opposite corner stationary until it must move to stay on screen.
      popover.style.width = `${width}px`;
      popover.style.height = `${height}px`;
      popover.style.left = `${Math.min(rect.left, window.innerWidth - width - 12)}px`;
      popover.style.top = `${Math.min(rect.top, window.innerHeight - height - 12)}px`;
      syncHighlightScroll();
    };
    resize.addEventListener("pointermove", resizeTo);
    resize.addEventListener("pointerup", resizeTo);
    resize.addEventListener("lostpointercapture", () => { drag = null; });

    input.addEventListener("keydown", (ev) => {
      const ke = ev as KeyboardEvent;
      ke.stopPropagation();
      if (ke.isComposing) return;
      if (ke.key === "Escape") {
        ke.preventDefault();
        cancel();
      } else if (ke.key === "Enter" && (!this.isBlock || ke.ctrlKey || ke.metaKey)) {
        ke.preventDefault();
        commit(true);
      }
    });
    cancelEdit = cancel;

    document.body.appendChild(popover);
    this.popoverEl = popover;
    this.positionPopover(popover);

    const scrollHost = this.dom.closest(".emde-document-scroll");
    const onScrollOrResize = () => {
      if (!drag && !finished && this.popoverEl) this.positionPopover(this.popoverEl);
    };
    const onOutsideDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!drag && target && !popover.contains(target) && !this.dom.contains(target)) {
        // Zero-reflow commit: target element (e.g. another formula `a ∈ (0, 1)`) never shifts,
        // so the user's click/dblclick lands 100% accurately on the new target!
        commit(false);
      }
    };

    document.addEventListener("mousedown", onOutsideDown, true);
    scrollHost?.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!finished) syncHighlightScroll();
          })
        : null;
    ro?.observe(input);

    this.cleanupEditListeners = () => {
      ro?.disconnect();
      document.removeEventListener("mousedown", onOutsideDown, true);
      scrollHost?.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
      this.renderHost = original;
      original.classList.remove("has-math-preview");
      preview.remove();
      releaseOverlay();
    };

    // Focus immediately at final settled coordinates (zero caret flash/jump!)
    input.focus({ preventScroll: true });
    const initLen = input.value.length;
    input.setSelectionRange(initLen, initLen);
    syncHighlightScroll();
    inputCaretController.syncNow(true);
    requestAnimationFrame(() => {
      if (finished || !input.isConnected) return;
      if (!drag) this.positionPopover(popover);
      syncHighlightScroll();
      inputCaretController.syncNow(true);
    });
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const prevLatex = String(this.node.attrs.latex || "");
    const nextLatex = String(node.attrs.latex || "");
    this.node = node;
    // Never wipe KaTeX DOM on decoration-only updates (preserves native dblclick!)
    if (!this.editing && nextLatex !== prevLatex) {
      if (this.deferredHydration) {
        this.renderHost.textContent = nextLatex.trim() || "…";
      } else {
        this.renderMath(nextLatex);
      }
    }
    return true;
  }

  stopEvent(_event: Event): boolean {
    return false;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    ++this.renderVersion;
    if (this.deferredHydration) {
      this.deferredHydration = false;
      lazyMathObserver?.unobserve(this.dom);
      lazyMathViewsByDom.delete(this.dom);
      activeLazyMathViews.delete(this);
    }
    this.teardownEditPopover();
  }
}
