import type { Node as PMNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import type { AnchorCheckResult } from "@/types/emde";
import {
  bindNativeTextInputGuards,
  bindOutsideDismiss,
  isolateAtomNodeView,
} from "@/editor/nodeViewGuards";
import { clearChipSelection } from "@/editor/chipSelectionPlugin";
import { toggleDriftDrawerForAnchor } from "@/codeblock/CodeBlockNodeView";
import { parseSourceAnchorMeta } from "@/utils/anchorComment";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { inputCaretController } from "@/utils/inputCaretController";
import { registerBlockingOverlay } from "@/utils/overlayBus";

function parseSimpleYamlPairs(raw: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key && val) pairs.push([key, val]);
  }
  return pairs;
}

/**
 * Quiet collapsible Frontmatter bar (Obsidian Properties / Bear inspired):
 * Displays concise key-value chips by default; click to inspect/edit raw YAML.
 */
export class FrontmatterNodeView implements NodeView {
  dom: HTMLElement;
  private node: PMNode;
  private view: EditorView;
  private getPos: () => number | undefined;
  private expanded = false;
  private cleanupOutside: (() => void) | null = null;
  private releaseOverlay: (() => void) | null = null;

  constructor(node: PMNode, view: EditorView, getPos: () => number | undefined) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;

    this.dom = document.createElement("div");
    this.dom.className = "emde-fm-bar";
    this.dom.setAttribute("data-emde-frontmatter", "true");
    isolateAtomNodeView(this.dom, () => this.expanded);
    this.dom.addEventListener("emde-open-edit", () => {
      if (!this.view.editable) return;
      if (!this.expanded) {
        this.dom.classList.remove("emde-chip-selected", "emde-chip-copied");
        clearChipSelection(this.view);
        this.expanded = true;
        this.render(true);
      }
    });
    this.render(false);
  }

  selectNode(): void {
    this.dom.draggable = false;
  }

  deselectNode(): void {
    this.dom.draggable = false;
  }

  private clearOutside() {
    if (this.cleanupOutside) {
      this.cleanupOutside();
      this.cleanupOutside = null;
    }
    if (this.releaseOverlay) {
      this.releaseOverlay();
      this.releaseOverlay = null;
    }
  }

  private render(animate = false) {
    const fromHeight = animate ? this.dom.getBoundingClientRect().height : 0;
    this.clearOutside();
    this.dom.classList.toggle("is-editing", this.expanded);
    this.dom.innerHTML = "";
    const raw = String(this.node.attrs.content || "");
    const pairs = parseSimpleYamlPairs(raw);

    if (!this.expanded) {
      const strip = document.createElement("div");
      strip.className = "emde-fm-chips";
      const openYamlEdit = (e: MouseEvent) => {
        if (!this.view.editable) return;
        e.preventDefault();
        e.stopPropagation();
        clearChipSelection(this.view);
        this.expanded = true;
        this.render(true);
      };
      // Unified Class-B Object rule: single-click selects with blue ring; double-click enters YAML edit
      strip.addEventListener("mousedown", (e) => {
        if (e.button === 0 && e.detail >= 2) openYamlEdit(e);
      });
      strip.addEventListener("dblclick", openYamlEdit);

      if (pairs.length === 0) {
        const empty = document.createElement("span");
        empty.className = "emde-fm-chip";
        empty.textContent = "YAML";
        strip.appendChild(empty);
      } else {
        for (const [k, v] of pairs.slice(0, 5)) {
          const chip = document.createElement("span");
          chip.className = "emde-fm-chip";
          const kEl = document.createElement("span");
          kEl.className = "emde-fm-k";
          kEl.textContent = k;
          const vEl = document.createElement("span");
          vEl.className = "emde-fm-v";
          vEl.textContent = v;
          chip.appendChild(kEl);
          chip.appendChild(vEl);
          strip.appendChild(chip);
        }
      }
      this.dom.appendChild(strip);
      if (animate && fromHeight > 0) {
        animateHeightTransition(this.dom, fromHeight);
        replayViewFadeIn(strip);
      }
      return;
    }

    const editorWrap = document.createElement("div");
    editorWrap.className = "emde-fm-editor";

    const head = document.createElement("div");
    head.className = "emde-fm-editor-head";
    const badge = document.createElement("span");
    badge.className = "emde-fm-editor-badge";
    badge.textContent = "YAML";
    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "emde-fm-done-btn";
    doneBtn.textContent = "完成";
    head.appendChild(badge);
    head.appendChild(doneBtn);
    editorWrap.appendChild(head);

    const ta = document.createElement("textarea");
    ta.value = raw;
    ta.spellcheck = false;
    ta.rows = Math.max(3, raw.split(/\r?\n/).length);
    bindNativeTextInputGuards(this.dom, ta);

    const autoGrow = () => {
      ta.style.height = "auto";
      ta.style.height = `${Math.max(84, ta.scrollHeight)}px`;
    };
    ta.addEventListener("input", autoGrow);

    let done = false;
    const commit = () => {
      if (done) return;
      done = true;
      this.clearOutside();
      const next = ta.value;
      const pos = this.getPos();
      this.expanded = false;
      if (pos !== undefined && next !== raw) {
        const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
          ...this.node.attrs,
          content: next,
        });
        this.view.dispatch(tr);
      }
      this.render(true);
    };

    doneBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    doneBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      commit();
    });

    const cancelEdit = () => {
      if (done) return;
      done = true;
      this.clearOutside();
      this.expanded = false;
      this.render(true);
      this.view.focus();
    };
    this.cleanupOutside = bindOutsideDismiss(this.dom, commit);
    this.releaseOverlay = registerBlockingOverlay("frontmatter-edit", {
      onEscape: cancelEdit,
    });
    ta.addEventListener("blur", () => {
      if (document.hasFocus()) commit();
    });
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        cancelEdit();
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        commit();
        this.view.focus();
      }
    });
    editorWrap.appendChild(ta);
    this.dom.appendChild(editorWrap);
    autoGrow();
    if (animate && fromHeight > 0) {
      animateHeightTransition(this.dom, fromHeight);
      replayViewFadeIn(editorWrap);
    }
    const focusTextareaCleanly = () => {
      if (done || !ta.isConnected) return;
      // Clear outer ProseMirror DOM selection first so Chromium/WebView2 never suppresses the textarea caret!
      window.getSelection()?.removeAllRanges();
      ta.focus({ preventScroll: true });
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
      inputCaretController.setCaretMode(inputCaretController.getSnapshot().caretMode);
    };
    focusTextareaCleanly();
    requestAnimationFrame(() => {
      if (!done && ta.isConnected) {
        autoGrow();
        if (document.activeElement !== ta) {
          focusTextareaCleanly();
        }
      }
    });
  }

  destroy(): void {
    this.clearOutside();
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const prevContent = String(this.node.attrs.content || "");
    const nextContent = String(node.attrs.content || "");
    this.node = node;
    // Never wipe child chip DOM on decoration-only updates (would break native dblclick!)
    if (!this.expanded && nextContent !== prevContent) {
      this.render();
    }
    return true;
  }

  stopEvent(event: Event): boolean {
    if (!this.expanded) return false;
    return this.dom.contains(event.target as Node);
  }

  ignoreMutation(): boolean {
    return true;
  }
}

const commentsByEditor = new WeakMap<EditorView, Set<HtmlCommentNodeView>>();
const latestAnchorResultsByEditor = new WeakMap<EditorView, AnchorCheckResult[]>();

export function broadcastAnchorChecksToComments(
  results: AnchorCheckResult[],
  pmView?: EditorView | null
): void {
  if (!pmView) return;
  latestAnchorResultsByEditor.set(pmView, results);
  const views = commentsByEditor.get(pmView);
  if (!views) return;
  for (const v of views) {
    if (v.isEditable) v.applyAnchorResults(results);
  }
}

/**
 * Quiet source-anchor bar for `<!-- emde:src="..." symbol="..." hash="..." -->`.
 * Presents `uart.c › UART_Init` subtly attached to the code block while preserving the
 * exact raw HTML comment on round-trip save.
 * - Single-click: selects with unified Class-B blue ring + QuickPopover (Copy / Peek Source / Diff / Edit)
 * - Double-click: immediately opens referenced source lines/symbol in Right Inspector Context Window
 * - Click `已漂移` pill: directly toggles paired CodeBlock inline Diff drawer
 */
export class HtmlCommentNodeView implements NodeView {
  dom: HTMLElement;
  private node: PMNode;
  private view: EditorView;
  private getPos: () => number | undefined;
  private onInspectAnchor?: (rawComment: string) => void;
  private anchorKey: { src: string; target: string } | null = null;
  private statusBadge: HTMLButtonElement | null = null;
  private editing = false;
  private cleanupOutside: (() => void) | null = null;
  private releaseOverlay: (() => void) | null = null;

  constructor(
    node: PMNode,
    view: EditorView,
    getPos: () => number | undefined,
    onInspectAnchor?: (rawComment: string) => void
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.onInspectAnchor = onInspectAnchor;
    this.dom = document.createElement("div");
    this.dom.setAttribute("data-emde-comment", "true");
    isolateAtomNodeView(this.dom, () => this.editing);
    this.dom.addEventListener("emde-open-edit", () => {
      if (!this.view.editable) return;
      if (!this.editing) {
        clearChipSelection(this.view);
        this.editing = true;
        this.render();
      }
    });
    let editorSet = commentsByEditor.get(this.view);
    if (!editorSet) {
      editorSet = new Set();
      commentsByEditor.set(this.view, editorSet);
    }
    editorSet.add(this);
    this.render();
    const cachedResults = latestAnchorResultsByEditor.get(this.view);
    if (this.view.editable && cachedResults && cachedResults.length > 0) {
      this.applyAnchorResults(cachedResults);
    }
  }

  get isEditable(): boolean {
    return this.view.editable;
  }

  selectNode(): void {
    this.dom.draggable = false;
  }

  deselectNode(): void {
    this.dom.draggable = false;
  }

  private clearOutside() {
    if (this.cleanupOutside) {
      this.cleanupOutside();
      this.cleanupOutside = null;
    }
    if (this.releaseOverlay) {
      this.releaseOverlay();
      this.releaseOverlay = null;
    }
  }

  private render() {
    this.clearOutside();
    this.dom.innerHTML = "";
    this.dom.classList.toggle("is-editing", this.editing);
    this.anchorKey = null;
    this.statusBadge = null;
    const content = String(this.node.attrs.content || "");

    if (this.editing) {
      this.dom.classList.remove("emde-chip-selected", "emde-chip-copied");
      clearChipSelection(this.view);
      this.dom.className = "emde-src-anchor-edit is-editing";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "emde-src-anchor-input";
      input.value = content;
      input.spellcheck = false;
      bindNativeTextInputGuards(this.dom, input);

      let done = false;
      const commit = () => {
        if (done) return;
        done = true;
        this.clearOutside();
        const next = input.value.trim();
        const pos = this.getPos();
        this.editing = false;
        if (pos !== undefined && next && next !== content) {
          const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
            ...this.node.attrs,
            content: next,
          });
          this.view.dispatch(tr);
        }
        this.render();
        const cachedResults = latestAnchorResultsByEditor.get(this.view);
        if (this.view.editable && cachedResults && cachedResults.length > 0) {
          this.applyAnchorResults(cachedResults);
        }
      };

      const cancelEdit = () => {
        if (done) return;
        done = true;
        this.clearOutside();
        this.editing = false;
        this.render();
        const cachedResults = latestAnchorResultsByEditor.get(this.view);
        if (this.view.editable && cachedResults && cachedResults.length > 0) {
          this.applyAnchorResults(cachedResults);
        }
        this.view.focus();
      };
      this.cleanupOutside = bindOutsideDismiss(this.dom, commit);
      this.releaseOverlay = registerBlockingOverlay("comment-edit", {
        onEscape: cancelEdit,
      });
      input.addEventListener("blur", () => {
        if (document.hasFocus()) commit();
      });
      input.addEventListener("keydown", (ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
          ev.preventDefault();
          commit();
          this.view.focus();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          cancelEdit();
        }
      });
      this.dom.appendChild(input);
      requestAnimationFrame(() => {
        if (!done && input.isConnected) {
          input.focus();
          input.select();
        }
      });
      return;
    }

    const anchorMeta = parseSourceAnchorMeta(content);

    if (anchorMeta) {
      const fullSrc = anchorMeta.src;
      const fileName = fullSrc.split("/").pop() || fullSrc;
      const target = anchorMeta.locatorLabel;

      this.anchorKey = { src: fullSrc, target };
      this.dom.className = "emde-src-anchor";
      this.dom.title = `${fullSrc}${target ? ` › ${target}` : ""}`;

      const labelWrap = document.createElement("span");
      labelWrap.className = "emde-src-label";
      labelWrap.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
        clearChipSelection(this.view);
        this.onInspectAnchor?.(content);
      });

      const fileSpan = document.createElement("span");
      fileSpan.className = "emde-src-file";
      fileSpan.textContent = fileName;
      labelWrap.appendChild(fileSpan);

      if (target) {
        const sep = document.createElement("span");
        sep.className = "emde-src-sep";
        sep.textContent = "›";
        const symSpan = document.createElement("span");
        symSpan.className = "emde-src-sym";
        symSpan.textContent = target;
        labelWrap.appendChild(sep);
        labelWrap.appendChild(symSpan);
      }
      this.dom.appendChild(labelWrap);

      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "emde-src-status";
      badge.style.display = "none";
      badge.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      badge.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.anchorKey && badge.classList.contains("is-drifted")) {
          toggleDriftDrawerForAnchor(this.anchorKey.src, this.anchorKey.target, this.view);
        }
      });
      this.dom.appendChild(badge);
      this.statusBadge = badge;
      return;
    }

    this.dom.className = "emde-html-comment-quiet";
    this.dom.textContent = content;
  }

  public applyAnchorResults(results: AnchorCheckResult[]) {
    if (!this.anchorKey || !this.statusBadge) return;
    const hit = results.find(
      (r) => r.src === this.anchorKey!.src && r.locatorLabel === this.anchorKey!.target
    );
    if (!hit || hit.status === "synced") {
      this.statusBadge.style.display = "none";
      this.statusBadge.textContent = "";
      this.statusBadge.className = "emde-src-status";
      this.statusBadge.removeAttribute("data-testid");
      this.statusBadge.removeAttribute("title");
      this.statusBadge.disabled = true;
      return;
    }
    if (hit.status === "drifted") {
      this.statusBadge.style.display = "inline-flex";
      this.statusBadge.className = "emde-src-status is-drifted";
      this.statusBadge.textContent = "已漂移";
      this.statusBadge.removeAttribute("title");
      this.statusBadge.disabled = false;
      this.statusBadge.setAttribute("data-testid", "anchor-drifted-badge");
    } else {
      this.statusBadge.style.display = "inline-flex";
      this.statusBadge.className = "emde-src-status is-missing";
      this.statusBadge.textContent = "缺失";
      this.statusBadge.title = hit.src;
      this.statusBadge.disabled = true;
      this.statusBadge.removeAttribute("data-testid");
    }
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const prev = String(this.node.attrs.content || "");
    const next = String(node.attrs.content || "");
    this.node = node;
    if (prev !== next) {
      this.render();
      const cachedResults = latestAnchorResultsByEditor.get(this.view);
      if (this.view.editable && cachedResults && cachedResults.length > 0) {
        this.applyAnchorResults(cachedResults);
      }
    }
    return true;
  }

  destroy(): void {
    this.clearOutside();
    const editorSet = commentsByEditor.get(this.view);
    if (editorSet) {
      editorSet.delete(this);
      if (editorSet.size === 0) commentsByEditor.delete(this.view);
    }
  }

  stopEvent(event: Event): boolean {
    if (this.editing) return this.dom.contains(event.target as Node);
    return Boolean(this.statusBadge && this.statusBadge.contains(event.target as Node));
  }

  ignoreMutation(): boolean {
    return true;
  }
}
