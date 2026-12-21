import type { Node as PMNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import type { ContextMenuAction, InspectorSelection, ThemeMode } from "@/types/emde";
import { bridge } from "@/services/bridge";
import { buildSandboxedSrcdoc } from "./htmlSandboxUtils";
import { isolateAtomNodeView } from "@/editor/nodeViewGuards";
import { markNodeChipCopied } from "@/editor/chipSelectionPlugin";
import {
  ICON_COPY_13,
  ICON_RESTORE_12,
  ICON_SUN_13,
  ICON_MOON_13,
  copyWithInlineFeedback,
  flashCopyFeedback,
} from "@/utils/icons";
import { buildChipContextMenu } from "@/utils/contextMenuBuilder";
import { dismissAllPassivePopovers } from "@/utils/overlayBus";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import {
  getMediaDarkOverride,
  makeMediaAdaptKey,
  resolveImageDarkMode,
  setMediaDarkOverride,
  subscribeMediaDarkAdapt,
  type SandboxDarkMode,
} from "@/utils/darkMediaAdapt";

export interface DiagramEmbedContext {
  getCurrentDocPath: () => string | null;
  getTheme: () => ThemeMode;
  onSelectInspector: (sel: InspectorSelection) => void;
  onRestoreInline: (pos: number, htmlSource: string) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuAction[]) => void;
}

const diagramsByEditor = new WeakMap<EditorView, Set<DiagramEmbedNodeView>>();

export function broadcastThemeToDiagrams(theme: ThemeMode, pmView?: EditorView | null) {
  if (!pmView) return;
  const views = diagramsByEditor.get(pmView);
  if (!views) return;
  for (const v of views) {
    v.refreshTheme(theme);
  }
}

export class DiagramEmbedNodeView implements NodeView {
  dom: HTMLElement;
  private node: PMNode;
  private view: EditorView;
  private getPos: () => number | undefined;
  private ctx: DiagramEmbedContext;

  private bodyEl: HTMLElement;
  private escBtn: HTMLButtonElement;
  private restoreBtn: HTMLButtonElement;
  private darkAdaptBtn: HTMLButtonElement;
  private htmlSource: string | null = null;
  private lastDarkAdapt: SandboxDarkMode = "native";
  private lastAutoDarkCandidate = false;
  private unsubDarkAdapt: (() => void) | null = null;
  private inViewport = typeof IntersectionObserver === "undefined";
  private activated = false;
  private observer: IntersectionObserver | null = null;
  private activeNonce: string | null = null;
  private lastSandboxHeight = 140;
  private msgHandler: ((ev: MessageEvent) => void) | null = null;
  private escHandler: ((ev: KeyboardEvent) => void) | null = null;
  private outsideHandler: ((ev: MouseEvent) => void) | null = null;
  private deactivate: (() => void) | null = null;
  private attachRaf = 0;
  private readyRaf = 0;
  private readyTimer: number | null = null;
  private destroyed = false;

  constructor(
    node: PMNode,
    view: EditorView,
    getPos: () => number | undefined,
    ctx: DiagramEmbedContext
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.ctx = ctx;

    this.dom = document.createElement("div");
    this.dom.className = "emde-diagram-embed";
    isolateAtomNodeView(this.dom, () => this.activated);
    this.dom.setAttribute("data-emde-file", String(node.attrs.emdeFile || ""));

    const header = document.createElement("div");
    header.className = "emde-block-toolbar";
    header.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    const badge = document.createElement("span");
    badge.className = "emde-tb-lang";
    badge.textContent = String(node.attrs.emdeFile || "");
    header.appendChild(badge);

    const actions = document.createElement("div");
    actions.className = "emde-tb-actions";

    this.escBtn = document.createElement("button");
    this.escBtn.type = "button";
    this.escBtn.className = "emde-tb-btn";
    this.escBtn.textContent = "Esc";
    this.escBtn.style.display = "none";
    this.escBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.deactivate?.();
    });
    actions.appendChild(this.escBtn);

    this.restoreBtn = document.createElement("button");
    this.restoreBtn.type = "button";
    this.restoreBtn.className = "emde-tb-btn emde-tb-accent";
    this.restoreBtn.innerHTML = `${ICON_RESTORE_12}<span>还原内联</span>`;
    this.restoreBtn.setAttribute("aria-label", "还原内联");
    this.restoreBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pos = this.getPos();
      if (pos !== undefined && this.htmlSource !== null) {
        this.ctx.onRestoreInline(pos, this.htmlSource);
      }
    });
    this.restoreBtn.style.display = this.view.editable ? "" : "none";
    actions.appendChild(this.restoreBtn);

    this.darkAdaptBtn = document.createElement("button");
    this.darkAdaptBtn.type = "button";
    this.darkAdaptBtn.className = "emde-tb-icon-btn";
    this.darkAdaptBtn.setAttribute("data-testid", "diagram-dark-adapt-btn");
    this.darkAdaptBtn.style.display = "none";
    this.darkAdaptBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.toggleDarkAdapt();
    });
    actions.appendChild(this.darkAdaptBtn);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "emde-tb-icon-btn";
    copyBtn.innerHTML = ICON_COPY_13;
    copyBtn.title = "复制";
    copyBtn.setAttribute("aria-label", "复制");
    copyBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.htmlSource !== null) {
        const pos = this.getPos();
        if (pos !== undefined) markNodeChipCopied(this.view, pos);
        copyWithInlineFeedback(this.htmlSource, copyBtn, copyBtn, 13);
      }
    });
    this.dom.addEventListener("emde-chip-copied", () => {
      flashCopyFeedback(copyBtn, copyBtn, 13);
    });
    actions.appendChild(copyBtn);

    header.appendChild(actions);
    this.dom.appendChild(header);

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "emde-preview-host";
    this.dom.appendChild(this.bodyEl);

    this.dom.addEventListener("contextmenu", (e) => {
      if (!this.ctx.onOpenContextMenu) return;
      e.preventDefault();
      e.stopPropagation();
      dismissAllPassivePopovers();
      const items = buildChipContextMenu({
        copyLabel: "复制",
        onCopy: () => {
          if (this.htmlSource !== null) {
            const pos = this.getPos();
            if (pos !== undefined) markNodeChipCopied(this.view, pos);
            copyWithInlineFeedback(this.htmlSource, copyBtn, copyBtn, 13);
          }
        },
        onCut: () => {
          if (this.htmlSource !== null) writeClipboardSafe(this.htmlSource);
          const pos = this.getPos();
          if (pos !== undefined) {
            this.view.dispatch(this.view.state.tr.delete(pos, pos + this.node.nodeSize));
          }
        },
        onDelete: () => {
          const pos = this.getPos();
          if (pos !== undefined) {
            this.view.dispatch(this.view.state.tr.delete(pos, pos + this.node.nodeSize));
          }
        },
        extras: [
          ...(this.ctx.getTheme() === "dark" &&
          (this.lastAutoDarkCandidate || getMediaDarkOverride(this.adaptKey()) !== undefined)
            ? [
                {
                  id: "diagram-dark-adapt",
                  label: this.lastDarkAdapt === "invert" ? "显示原色" : "暗色适配",
                  run: () => this.toggleDarkAdapt(),
                },
              ]
            : []),
          ...(this.view.editable
            ? [
                {
                  id: "diagram-restore",
                  label: "还原",
                  run: () => {
                    const pos = this.getPos();
                    if (pos !== undefined && this.htmlSource !== null) {
                      this.ctx.onRestoreInline(pos, this.htmlSource);
                    }
                  },
                },
              ]
            : []),
        ],
      });
      this.ctx.onOpenContextMenu(e.clientX, e.clientY, items);
    });

    this.dom.addEventListener("mousedown", () => {
      const pos = this.getPos();
      if (pos !== undefined) {
        this.ctx.onSelectInspector({
          kind: "diagram",
          pos,
          title: String(this.node.attrs.alt || this.node.attrs.emdeFile),
          pngSrc: String(this.node.attrs.src || ""),
          emdeFile: String(this.node.attrs.emdeFile || ""),
          isInline: false,
          lineCount: this.htmlSource ? this.htmlSource.split(/\r?\n/).length : 0,
        });
      }
    });

    if (typeof IntersectionObserver !== "undefined") {
      const attach = () => {
        if (!this.dom.isConnected || this.observer) return;
        const scrollRoot = this.dom.closest(".emde-document-scroll, .emde-ctx-md-rendered") as HTMLElement | null;
        const margin = this.view.editable ? "900px 0px 900px 0px" : "320px 0px 320px 0px";
        this.observer = new IntersectionObserver(
          (entries) => {
            if (scrollRoot && scrollRoot.clientHeight === 0) return;
            const visible = entries[0]?.isIntersecting ?? true;
            if (visible !== this.inViewport) {
              this.inViewport = visible;
              this.render();
            }
          },
          { root: scrollRoot, rootMargin: margin }
        );
        this.observer.observe(this.dom);
      };
      queueMicrotask(() => {
        if (this.destroyed) return;
        if (this.dom.isConnected) attach();
        else {
          this.attachRaf = requestAnimationFrame(() => {
            this.attachRaf = 0;
            if (!this.destroyed) attach();
          });
        }
      });
    }

    let editorSet = diagramsByEditor.get(this.view);
    if (!editorSet) {
      editorSet = new Set();
      diagramsByEditor.set(this.view, editorSet);
    }
    editorSet.add(this);
    this.unsubDarkAdapt = subscribeMediaDarkAdapt((key) => {
      if (key === this.adaptKey()) this.render();
    });
    void this.loadAndRender();
  }

  private adaptKey(): string {
    return makeMediaAdaptKey(
      this.ctx.getCurrentDocPath(),
      `diagram:${String(this.node.attrs.emdeFile || this.node.attrs.src || "")}`
    );
  }

  private toggleDarkAdapt() {
    const next = this.lastDarkAdapt === "invert" ? "original" : "invert";
    setMediaDarkOverride(this.adaptKey(), next);
  }

  private refreshDarkAdaptBtn() {
    const override = getMediaDarkOverride(this.adaptKey());
    const show =
      this.ctx.getTheme() === "dark" &&
      Boolean(this.htmlSource) &&
      (this.lastAutoDarkCandidate || override !== undefined);
    if (!show) {
      this.darkAdaptBtn.style.display = "none";
      return;
    }
    const isInverted = this.lastDarkAdapt === "invert";
    this.darkAdaptBtn.style.display = "inline-flex";
    this.darkAdaptBtn.innerHTML = isInverted ? ICON_SUN_13 : ICON_MOON_13;
    this.darkAdaptBtn.title = isInverted ? "显示原色" : "暗色适配";
    this.darkAdaptBtn.setAttribute("aria-label", isInverted ? "显示原色" : "暗色适配");
  }

  private async loadAndRender() {
    try {
      this.htmlSource = await bridge.readDiagramSource(
        this.ctx.getCurrentDocPath(),
        String(this.node.attrs.src || ""),
        String(this.node.attrs.emdeFile || "")
      );
    } catch {
      this.htmlSource = null;
    }
    this.restoreBtn.disabled = this.htmlSource === null;
    this.render();
  }

  private cleanupListeners() {
    this.deactivate = null;
    this.escBtn.style.display = "none";
    if (this.readyRaf) {
      cancelAnimationFrame(this.readyRaf);
      this.readyRaf = 0;
    }
    if (this.readyTimer !== null) {
      window.clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.msgHandler) {
      window.removeEventListener("message", this.msgHandler);
      this.msgHandler = null;
    }
    if (this.escHandler) {
      window.removeEventListener("keydown", this.escHandler);
      this.escHandler = null;
    }
    if (this.outsideHandler) {
      document.removeEventListener("mousedown", this.outsideHandler);
      this.outsideHandler = null;
    }
  }

  private render() {
    this.cleanupListeners();
    this.bodyEl.innerHTML = "";

    if (!this.inViewport || !this.htmlSource) {
      this.lastDarkAdapt = "native";
      this.lastAutoDarkCandidate = false;
      this.refreshDarkAdaptBtn();
      const fallback = document.createElement("div");
      fallback.className = "emde-diagram-fallback";
      const img = document.createElement("img");
      const rawSrc = String(this.node.attrs.src || "");
      const resolvedSrc = bridge.resolveAssetUrl(this.ctx.getCurrentDocPath(), rawSrc);
      img.src = resolvedSrc;
      img.alt = String(this.node.attrs.alt || "");
      img.setAttribute(
        "data-dark-adapt",
        resolveImageDarkMode(rawSrc, resolvedSrc, getMediaDarkOverride(this.adaptKey()))
      );
      fallback.appendChild(img);
      this.bodyEl.appendChild(fallback);
      return;
    }

    const built = buildSandboxedSrcdoc(
      this.htmlSource,
      "html",
      this.ctx.getTheme(),
      getMediaDarkOverride(this.adaptKey())
    );
    this.lastDarkAdapt = built.darkAdapt;
    this.lastAutoDarkCandidate = built.autoDarkCandidate;
    this.refreshDarkAdaptBtn();
    this.activeNonce = built.nonce;

    const wrap = document.createElement("div");
    wrap.className = "emde-scroll-passthrough";
    wrap.setAttribute("data-sandbox-active", "false");

    const iframe = document.createElement("iframe");
    iframe.className = "emde-sandbox-iframe";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("data-dark-adapt", built.darkAdapt);
    iframe.srcdoc = built.srcdoc;
    iframe.style.height = `${this.lastSandboxHeight}px`;

    const markReady = () => {
      if (this.readyTimer !== null) {
        window.clearTimeout(this.readyTimer);
        this.readyTimer = null;
      }
      if (!this.destroyed) iframe.classList.add("is-ready");
    };
    iframe.addEventListener("load", () => {
      if (this.readyRaf) cancelAnimationFrame(this.readyRaf);
      this.readyRaf = requestAnimationFrame(() => {
        this.readyRaf = 0;
        markReady();
      });
    });
    this.readyTimer = window.setTimeout(markReady, 180);

    const shield = document.createElement("div");
    shield.className = "emde-passthrough-shield";

    const setActive = (active: boolean) => {
      this.activated = active;
      wrap.setAttribute("data-sandbox-active", active ? "true" : "false");
      shield.style.display = active ? "none" : "block";
      this.escBtn.style.display = active ? "inline-flex" : "none";
    };
    this.deactivate = () => setActive(false);

    shield.addEventListener("click", (e) => {
      e.stopPropagation();
      setActive(true);
    });

    this.escHandler = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && this.activated) setActive(false);
    };
    window.addEventListener("keydown", this.escHandler);

    this.outsideHandler = (ev: MouseEvent) => {
      if (this.activated && !wrap.contains(ev.target as Node)) setActive(false);
    };
    document.addEventListener("mousedown", this.outsideHandler);

    this.msgHandler = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; nonce?: string; height?: number } | null;
      if (
        data &&
        data.type === "emde-sandbox-height" &&
        data.nonce === this.activeNonce &&
        typeof data.height === "number"
      ) {
        const clamped = Math.max(80, Math.min(data.height, 960));
        this.lastSandboxHeight = clamped;
        iframe.style.height = `${clamped}px`;
        markReady();
      }
    };
    window.addEventListener("message", this.msgHandler);

    wrap.appendChild(iframe);
    wrap.appendChild(shield);
    this.bodyEl.appendChild(wrap);
  }

  public refreshTheme(_theme: ThemeMode) {
    if (this.inViewport && this.htmlSource) {
      this.render();
    }
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const changed = node.attrs.emdeFile !== this.node.attrs.emdeFile;
    this.node = node;
    if (changed) void this.loadAndRender();
    return true;
  }

  stopEvent(event: Event): boolean {
    return this.dom.contains(event.target as Node);
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy() {
    this.destroyed = true;
    if (this.attachRaf) {
      cancelAnimationFrame(this.attachRaf);
      this.attachRaf = 0;
    }
    const editorSet = diagramsByEditor.get(this.view);
    if (editorSet) {
      editorSet.delete(this);
      if (editorSet.size === 0) diagramsByEditor.delete(this.view);
    }
    this.unsubDarkAdapt?.();
    this.unsubDarkAdapt = null;
    this.cleanupListeners();
    this.observer?.disconnect();
  }
}
