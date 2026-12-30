import React from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Node as PMNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import type {
  AnnotationDocument,
  ContextMenuEntry,
  InspectorSelection,
  LoadedAnnotationSidecar,
  ThemeMode,
} from "@/types/emde";
import { bridge } from "@/services/bridge";
import { isolateAtomNodeView } from "@/editor/nodeViewGuards";
import { mountScrollPassthroughHost, type ScrollPassthroughHandle } from "./scrollPassthroughHost";
import { LayeredAnnotationCanvas } from "@/viewer/annotation/LayeredAnnotationCanvas";
import { compositeAnnotatedPng } from "@/viewer/annotation/annotationComposite";
import type { AnnotationStudioRequest } from "@/layout/AnnotationStudioModal";

export interface AnnotationEmbedContext {
  getCurrentDocPath: () => string | null;
  getTheme: () => ThemeMode;
  onSelectInspector: (sel: InspectorSelection) => void;
  onOpenAnnotationStudio?: (req: AnnotationStudioRequest) => void;
  onTrackSymbol?: (symbolName: string) => void;
  onInspectSvdReg?: (regQuery: string) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuEntry[]) => void;
}

let annEmbedSeq = 0;

export class AnnotationEmbedNodeView implements NodeView {
  dom: HTMLElement;
  private node: PMNode;
  private view: EditorView;
  private getPos: () => number | undefined;
  private ctx: AnnotationEmbedContext;

  private bodyEl: HTMLDivElement;
  private escBtn: HTMLButtonElement;
  private studioBtn: HTMLButtonElement;
  private passthrough: ScrollPassthroughHandle | null = null;
  private root: Root | null = null;
  private loaded: LoadedAnnotationSidecar | null = null;
  private baseImageUrl = "";
  private selectedItemId: string | null = null;
  private activated = false;
  private destroyed = false;
  private loadSeq = 0;
  private onOutsideMouseDown: ((ev: MouseEvent) => void) | null = null;

  constructor(
    node: PMNode,
    view: EditorView,
    getPos: () => number | undefined,
    ctx: AnnotationEmbedContext
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.ctx = ctx;

    this.dom = document.createElement("div");
    this.dom.className = "emde-diagram-embed emde-ann-embed";
    isolateAtomNodeView(this.dom, () => this.activated);
    this.dom.setAttribute("data-ann-file", String(node.attrs.emdeFile || ""));

    const header = document.createElement("div");
    header.className = "emde-block-toolbar";
    header.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    const badge = document.createElement("span");
    badge.className = "emde-tb-lang";
    badge.textContent = String(node.attrs.emdeFile || "annotation");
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
      this.passthrough?.deactivate();
    });
    actions.appendChild(this.escBtn);

    this.studioBtn = document.createElement("button");
    this.studioBtn.type = "button";
    this.studioBtn.className = "emde-tb-btn emde-tb-accent";
    this.studioBtn.textContent = "编辑";
    this.studioBtn.style.display = this.view.editable ? "" : "none";
    this.studioBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openStudio();
    });
    actions.appendChild(this.studioBtn);

    header.appendChild(actions);
    this.dom.appendChild(header);

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "emde-ann-embed-body";
    this.dom.appendChild(this.bodyEl);

    void this.loadSidecar();
  }

  private openStudio(): void {
    if (!this.loaded || !this.ctx.onOpenAnnotationStudio) return;
    this.ctx.onOpenAnnotationStudio({
      title: String(this.node.attrs.alt || this.node.attrs.emdeFile || "分层标注"),
      baseImageUrl: this.baseImageUrl,
      doc: this.loaded.doc,
      onSave: async (nextDoc, pngBase64) => {
        await this.persistDoc(nextDoc, pngBase64);
      },
    });
  }

  private persistSeq = 0;
  private jsonSaveTimer: number | null = null;
  private pngBakeTimer: number | null = null;
  private pendingDocToSave: AnnotationDocument | null = null;
  private saveChain: Promise<void> = Promise.resolve();

  private enqueueSave(nextDoc: AnnotationDocument, includePng: boolean, preRenderedPng?: string | null): Promise<void> {
    const seq = ++this.persistSeq;
    const src = String(this.node.attrs.src || "");
    const annFile = String(this.node.attrs.emdeFile || "");
    const baseImgUrl = this.baseImageUrl;
    const currentDocPath = this.ctx.getCurrentDocPath();

    const task = async () => {
      if (seq !== this.persistSeq) return;
      const pngBase64 =
        preRenderedPng !== undefined
          ? preRenderedPng
          : includePng
          ? await compositeAnnotatedPng(baseImgUrl, nextDoc)
          : null;
      if (seq !== this.persistSeq) return;
      const saved = await bridge.saveAnnotationSidecar({
        currentDocPath,
        imgSrc: src,
        annParam: annFile,
        doc: nextDoc,
        pngBase64,
      });
      if (this.destroyed || seq !== this.persistSeq) return;
      this.loaded = saved;
      this.renderStage();
      this.notifyInspector(false);
    };
    this.saveChain = this.saveChain.then(task, task);
    return this.saveChain;
  }

  private scheduleDebouncedPersist(nextDoc: AnnotationDocument): void {
    this.pendingDocToSave = nextDoc;
    if (this.jsonSaveTimer !== null) window.clearTimeout(this.jsonSaveTimer);
    if (this.pngBakeTimer !== null) window.clearTimeout(this.pngBakeTimer);
    // Fast JSON save after 300ms pause (zero PNG encode stall during typing)
    this.jsonSaveTimer = window.setTimeout(() => {
      this.jsonSaveTimer = null;
      const doc = this.pendingDocToSave;
      if (doc && !this.destroyed) {
        void this.enqueueSave(doc, false);
      }
    }, 300);
    // Deferred async toBlob PNG composite after 900ms idle
    this.pngBakeTimer = window.setTimeout(() => {
      this.pngBakeTimer = null;
      const doc = this.pendingDocToSave;
      this.pendingDocToSave = null;
      if (doc && !this.destroyed) {
        void this.enqueueSave(doc, true);
      }
    }, 900);
  }

  private async persistDoc(nextDoc: AnnotationDocument, preRenderedPng?: string | null): Promise<void> {
    if (this.jsonSaveTimer !== null) {
      window.clearTimeout(this.jsonSaveTimer);
      this.jsonSaveTimer = null;
    }
    if (this.pngBakeTimer !== null) {
      window.clearTimeout(this.pngBakeTimer);
      this.pngBakeTimer = null;
    }
    this.pendingDocToSave = null;
    await this.enqueueSave(nextDoc, true, preRenderedPng);
  }

  private notifyInspector(autoOpen = false): void {
    if (this.destroyed || !this.loaded) return;
    const pos = this.getPos() ?? 0;
    this.ctx.onSelectInspector({
      kind: "annotation",
      pos,
      src: String(this.node.attrs.src || ""),
      annFile: String(this.node.attrs.emdeFile || ""),
      layerCount: this.loaded.doc.annotations.length,
      autoOpen,
      loaded: this.loaded,
      selectedItemId: this.selectedItemId,
      onSelectItem: (id) => {
        this.selectedItemId = id;
        this.renderStage();
        this.notifyInspector(false);
      },
      onUpdateDoc: this.view.editable
        ? (nextDoc) => {
            if (!this.loaded) return;
            this.loaded = { ...this.loaded, doc: nextDoc };
            this.renderStage();
            this.notifyInspector(false);
            this.scheduleDebouncedPersist(nextDoc);
          }
        : undefined,
      onOpenStudio: this.view.editable ? () => this.openStudio() : undefined,
      onOpenLinkSymbol: this.ctx.onTrackSymbol,
      onOpenLinkReg: this.ctx.onInspectSvdReg,
    });
  }

  private async loadSidecar(): Promise<void> {
    const seq = ++this.loadSeq;
    const src = String(this.node.attrs.src || "");
    const annFile = String(this.node.attrs.emdeFile || "");
    try {
      const loaded = await bridge.loadAnnotationSidecar(
        this.ctx.getCurrentDocPath(),
        src,
        annFile
      );
      if (this.destroyed || seq !== this.loadSeq) return;
      this.loaded = loaded;
      this.baseImageUrl = bridge.resolveAssetUrl("", loaded.baseImageRelPath);
      this.mountPassthroughAndRender();
    } catch (err) {
      if (this.destroyed || seq !== this.loadSeq) return;
      this.bodyEl.textContent = `无法加载标注文件（${annFile}）：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private mountPassthroughAndRender(): void {
    if (this.destroyed) return;
    if (!this.passthrough) {
      this.bodyEl.innerHTML = "";
      const stageContainer = document.createElement("div");
      stageContainer.className = "emde-ann-stage-host";
      stageContainer.addEventListener("dblclick", (e) => {
        if (!this.view.editable) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest(".emde-ann-label-pill, .emde-ann-callout-pin, .emde-ann-note-bar button")) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        this.openStudio();
      });
      this.passthrough = mountScrollPassthroughHost({
        container: this.bodyEl,
        content: stageContainer,
        overlayId: `ann-embed-${++annEmbedSeq}`,
        mode: "native",
        escBtn: this.escBtn,
        yieldCtrlWheel: true,
        onActiveChange: (active) => {
          this.activated = active;
          this.renderStage();
          if (active) this.notifyInspector(true);
        },
        onEscape: () => {
          if (this.selectedItemId !== null) {
            this.selectedItemId = null;
            this.renderStage();
          }
        },
      });
      if (!this.onOutsideMouseDown) {
        this.onOutsideMouseDown = (ev: MouseEvent) => {
          if (this.selectedItemId === null) return;
          const target = ev.target as HTMLElement | null;
          if (!target) return;
          if (
            this.dom.contains(target) ||
            target.closest(".emde-right-panel, .emde-ann-studio-backdrop")
          ) {
            return;
          }
          this.selectedItemId = null;
          this.renderStage();
        };
        document.addEventListener("mousedown", this.onOutsideMouseDown);
      }
      this.root = createRoot(stageContainer);
    }
    this.renderStage();
  }

  private renderStage(): void {
    if (this.destroyed || !this.root || !this.loaded) return;
    const doc = this.loaded.doc;
    this.root.render(
      React.createElement(LayeredAnnotationCanvas, {
        baseImageUrl: this.baseImageUrl,
        alt: String(this.node.attrs.alt || ""),
        doc,
        editable: this.view.editable && this.activated,
        selectedItemId: this.selectedItemId,
        onSelectItem: (id) => {
          this.selectedItemId = id;
          this.renderStage();
          this.notifyInspector(id !== null);
        },
        onChangeItems: (nextItems, commit) => {
          if (!this.loaded) return;
          const nextDoc = { ...this.loaded.doc, annotations: nextItems };
          this.loaded = { ...this.loaded, doc: nextDoc };
          this.renderStage();
          if (commit) {
            void this.persistDoc(nextDoc);
          }
        },
        onOpenLinkSymbol: this.ctx.onTrackSymbol,
        onOpenLinkReg: this.ctx.onInspectSvdReg,
      })
    );
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const sameSrc = node.attrs.src === this.node.attrs.src && node.attrs.emdeFile === this.node.attrs.emdeFile;
    this.node = node;
    if (!sameSrc) {
      void this.loadSidecar();
    }
    return true;
  }

  stopEvent(ev: Event): boolean {
    if (ev.type === "wheel") return false;
    if (this.activated) return true;
    const t = ev.target as HTMLElement | null;
    if (t?.closest(".emde-block-toolbar, .emde-passthrough-shield, .emde-ann-canvas-wrap")) return true;
    return false;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    const pending = this.pendingDocToSave;
    if (this.jsonSaveTimer !== null) {
      window.clearTimeout(this.jsonSaveTimer);
      this.jsonSaveTimer = null;
    }
    if (this.pngBakeTimer !== null) {
      window.clearTimeout(this.pngBakeTimer);
      this.pngBakeTimer = null;
    }
    this.pendingDocToSave = null;
    if (pending) {
      void this.enqueueSave(pending, true);
    }
    if (this.onOutsideMouseDown) {
      document.removeEventListener("mousedown", this.onOutsideMouseDown);
      this.onOutsideMouseDown = null;
    }
    this.destroyed = true;
    this.loadSeq += 1;
    this.passthrough?.destroy();
    this.passthrough = null;
    const r = this.root;
    this.root = null;
    if (r) {
      queueMicrotask(() => r.unmount());
    }
  }
}
