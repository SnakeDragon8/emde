import type { Node as PMNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { ContextMenuEntry, InspectorSelection, ThemeMode } from "@/types/emde";
import { parseImageFragment } from "@/editor/markdownRoundtrip";
import { isolateAtomNodeView } from "@/editor/nodeViewGuards";
import {
  formatPdfFragmentSrc,
  loadPdfDocument,
  pinPdfDocument,
  renderPdfCropToDataUrl,
  renderPdfToCanvas,
  unpinPdfDocument,
  type PdfNormRect,
} from "@/services/pdfRuntime";
import type { LightboxSvgDiagram } from "@/layout/ImageLightbox";

export interface PdfCropEmbedContext {
  getCurrentDocPath: () => string | null;
  getTheme: () => ThemeMode;
  onSelectInspector: (sel: InspectorSelection) => void;
  onOpenLightboxImage?: (src: string, alt: string) => void;
  onOpenSvgDiagram?: (diagram: LightboxSvgDiagram) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuEntry[]) => void;
}

function fileBasename(rawPath: string): string {
  const clean = rawPath.split("#")[0].split("?")[0];
  const parts = clean.replace(/\\/g, "/").split("/");
  return decodeURIComponent(parts[parts.length - 1] || clean);
}

export class PdfCropEmbedNodeView implements NodeView {
  dom: HTMLElement;
  private node: PMNode;
  private view: EditorView;
  private getPos: () => number | undefined;
  private ctx: PdfCropEmbedContext;

  private stageEl: HTMLDivElement;
  private floatToolsEl: HTMLDivElement;
  private invertBtn: HTMLButtonElement;
  private canvasEl: HTMLCanvasElement;
  private statusEl: HTMLDivElement;
  private capTitleEl: HTMLSpanElement;
  private capSourceTextEl: HTMLSpanElement;

  private io: IntersectionObserver | null = null;
  private ro: ResizeObserver | null = null;
  private resizeTimer: number | null = null;
  private lastRenderWidth = 0;
  private hasEnteredViewport = false;
  private canvasPopulated = false;
  private activeTask: RenderTask | null = null;
  private loadedDoc: PDFDocumentProxy | null = null;
  private destroyed = false;
  private renderSeq = 0;
  private invertInDark = true;
  private totalPages = 0;

  constructor(
    node: PMNode,
    view: EditorView,
    getPos: () => number | undefined,
    ctx: PdfCropEmbedContext
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.ctx = ctx;

    this.dom = document.createElement("div");
    this.dom.className = "emde-diagram-embed emde-pdf-embed";
    this.dom.setAttribute("data-testid", "emde-pdf-crop-embed");
    isolateAtomNodeView(this.dom, () => false);

    // Stage: figure-first visual canvas + top-right hover floating controls
    this.stageEl = document.createElement("div");
    this.stageEl.className = "emde-pdf-stage";
    this.stageEl.title = "单击在右侧手册工作台定位原页 · 双击全屏放大";
    this.stageEl.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      this.openInInspector();
    });
    this.stageEl.addEventListener("dblclick", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) return;
      e.preventDefault();
      e.stopPropagation();
      void this.openLightbox();
    });
    this.stageEl.addEventListener("contextmenu", (e) => {
      if (!this.ctx.onOpenContextMenu) return;
      e.preventDefault();
      e.stopPropagation();
      const items: ContextMenuEntry[] = [
        {
          id: "pdf-open-sidebar",
          label: "在右侧手册工作台打开原页",
          run: () => this.openInInspector(),
        },
        {
          id: "pdf-open-lightbox",
          label: "全屏放大查看切片",
          run: () => void this.openLightbox(),
        },
      ];
      if (this.ctx.getTheme() === "dark") {
        items.push({
          id: "pdf-toggle-invert",
          label: this.invertInDark ? "切换为原色白底" : "切换为暗色护眼反色",
          run: () => {
            this.invertInDark = !this.invertInDark;
            this.syncInvertAttr();
          },
        });
      }
      items.push({
        id: "pdf-copy-ref",
        label: "复制 Markdown 切片引用",
        run: () => {
          const alt = String(this.node.attrs.alt || "");
          const src = String(this.node.attrs.src || "");
          void navigator.clipboard?.writeText(`![${alt}](${src})`).catch(() => {});
        },
      });
      this.ctx.onOpenContextMenu(e.clientX, e.clientY, items);
    });

    this.floatToolsEl = document.createElement("div");
    this.floatToolsEl.className = "emde-pdf-float-tools";
    this.floatToolsEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "emde-pdf-tool-btn";
    zoomBtn.textContent = "放大";
    zoomBtn.title = "全屏高清灯箱查看";
    zoomBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.openLightbox();
    });
    this.floatToolsEl.appendChild(zoomBtn);

    this.invertBtn = document.createElement("button");
    this.invertBtn.type = "button";
    this.invertBtn.className = "emde-pdf-tool-btn emde-pdf-dark-only";
    this.invertBtn.title = "暗色主题下切换纸面柔和反色 / 原色";
    this.invertBtn.textContent = "原色";
    this.invertBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.invertInDark = !this.invertInDark;
      this.syncInvertAttr();
    });
    this.floatToolsEl.appendChild(this.invertBtn);

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "emde-pdf-tool-btn is-primary";
    openBtn.textContent = "原页 ↗";
    openBtn.title = "在右侧手册工作台打开对应页并聚光高亮";
    openBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openInInspector();
    });
    this.floatToolsEl.appendChild(openBtn);

    this.stageEl.appendChild(this.floatToolsEl);

    this.statusEl = document.createElement("div");
    this.statusEl.className = "emde-pdf-crop-status";
    this.statusEl.textContent = "正在加载 PDF 切片…";
    this.stageEl.appendChild(this.statusEl);

    this.canvasEl = document.createElement("canvas");
    this.canvasEl.className = "emde-pdf-crop-canvas";
    this.canvasEl.style.display = "none";
    this.stageEl.appendChild(this.canvasEl);

    this.dom.appendChild(this.stageEl);

    // Bottom quiet academic figure caption bar
    const caption = document.createElement("div");
    caption.className = "emde-pdf-caption";
    caption.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    this.capTitleEl = document.createElement("span");
    this.capTitleEl.className = "emde-pdf-cap-title";
    caption.appendChild(this.capTitleEl);

    const srcBtn = document.createElement("button");
    srcBtn.type = "button";
    srcBtn.className = "emde-pdf-cap-src";
    srcBtn.title = "点击在右侧手册工作台查看原页";
    srcBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openInInspector();
    });

    const pdfTag = document.createElement("span");
    pdfTag.className = "emde-pdf-tag";
    pdfTag.textContent = "PDF";
    srcBtn.appendChild(pdfTag);

    this.capSourceTextEl = document.createElement("span");
    this.capSourceTextEl.className = "emde-pdf-cap-src-text";
    srcBtn.appendChild(this.capSourceTextEl);

    caption.appendChild(srcBtn);
    this.dom.appendChild(caption);

    this.syncCaptionMeta();
    this.syncInvertAttr();

    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(() => {
        if (!this.hasEnteredViewport || this.destroyed) return;
        const nextW = this.computeTargetWidth();
        if (Math.abs(nextW - this.lastRenderWidth) < 24) return;
        if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
        this.resizeTimer = window.setTimeout(() => {
          this.resizeTimer = null;
          if (!this.destroyed) void this.renderSlice();
        }, 140);
      });
      this.ro.observe(this.stageEl);
    }

    if (typeof IntersectionObserver !== "undefined") {
      this.io = new IntersectionObserver(
        (entries) => {
          const isVisible = entries.some((en) => en.isIntersecting);
          if (isVisible) {
            this.hasEnteredViewport = true;
            if (!this.canvasPopulated) {
              void this.renderSlice();
            }
          } else if (this.hasEnteredViewport && this.canvasPopulated) {
            // Release off-screen HiDPI canvas backing store while keeping layout height stable
            const curH = this.canvasEl.getBoundingClientRect().height;
            if (curH > 0) {
              this.stageEl.style.minHeight = `${Math.round(curH)}px`;
            }
            this.canvasPopulated = false;
            this.canvasEl.width = 0;
            this.canvasEl.height = 0;
          }
        },
        { rootMargin: "1800px 0px" }
      );
      this.io.observe(this.dom);
    } else {
      this.hasEnteredViewport = true;
      void this.renderSlice();
    }
  }

  private computeTargetWidth(): number {
    return Math.max(320, Math.min(860, (this.stageEl.clientWidth || 680) - 28));
  }

  private parseCurrent(): { baseSrc: string; page: number; rect?: PdfNormRect } {
    const rawSrc = String(this.node.attrs.src || "");
    const route = parseImageFragment(rawSrc);
    if (route.kind === "pdf_crop") {
      return { baseSrc: route.baseSrc, page: route.page, rect: route.rect };
    }
    return { baseSrc: rawSrc.split("#")[0], page: 1 };
  }

  private syncCaptionMeta(): void {
    const { baseSrc, page } = this.parseCurrent();
    const alt = String(this.node.attrs.alt || "").trim();
    const fileName = fileBasename(baseSrc);
    this.capTitleEl.textContent = alt || fileName;
    this.capTitleEl.title = alt || fileName;
    const totalSuffix = this.totalPages > 0 ? ` / ${this.totalPages}` : "";
    this.capSourceTextEl.textContent = `${fileName} · P.${page}${totalSuffix}`;
    this.dom.setAttribute("data-pdf-src", baseSrc);
    this.dom.setAttribute("data-pdf-page", String(page));
  }

  private syncInvertAttr(): void {
    this.dom.setAttribute("data-pdf-invert", this.invertInDark ? "auto" : "off");
    this.invertBtn.textContent = this.invertInDark ? "原色" : "反色";
  }

  private async openLightbox(): Promise<void> {
    if (!this.ctx.onOpenLightboxImage) return;
    const { baseSrc, page, rect } = this.parseCurrent();
    const alt = String(this.node.attrs.alt || "").trim() || `${fileBasename(baseSrc)} P.${page}`;
    try {
      let doc = this.loadedDoc;
      if (!doc) {
        const loaded = await loadPdfDocument(this.ctx.getCurrentDocPath(), baseSrc);
        doc = loaded.doc;
        this.loadedDoc = doc;
      }
      const dataUrl = await renderPdfCropToDataUrl({
        doc,
        pageNumber: page,
        rect: rect ?? null,
        targetCssWidth: 1280,
      });
      if (!this.destroyed) {
        this.ctx.onOpenLightboxImage(dataUrl, alt);
      }
    } catch {
      // Fallback to existing canvas snapshot if offscreen render fails
      if (!this.destroyed && this.canvasEl.width > 0) {
        try {
          this.ctx.onOpenLightboxImage(this.canvasEl.toDataURL("image/png"), alt);
        } catch {
          // ignore
        }
      }
    }
  }

  private openInInspector(): void {
    const { baseSrc, page, rect } = this.parseCurrent();
    const pos = this.getPos();
    this.ctx.onSelectInspector({
      kind: "pdf",
      pos: typeof pos === "number" ? pos : undefined,
      src: baseSrc,
      docPath: this.ctx.getCurrentDocPath(),
      title: String(this.node.attrs.alt || fileBasename(baseSrc)),
      page,
      rect: rect ?? null,
      autoOpen: true,
      onUpdateCrop:
        this.view.editable && typeof pos === "number"
          ? (nextPage: number, nextRect: PdfNormRect | null) => {
              const curPos = this.getPos();
              if (typeof curPos !== "number") return;
              const target = this.view.state.doc.nodeAt(curPos);
              if (!target || target.type !== this.node.type) return;
              const nextSrc = formatPdfFragmentSrc(baseSrc, nextPage, nextRect);
              const tr = this.view.state.tr.setNodeMarkup(curPos, undefined, {
                ...target.attrs,
                src: nextSrc,
                emdeFile: nextSrc,
                rawId: null,
              });
              this.view.dispatch(tr);
            }
          : undefined,
    });
  }

  private async renderSlice(): Promise<void> {
    if (this.destroyed || !this.hasEnteredViewport) return;
    const seq = ++this.renderSeq;
    if (this.activeTask) {
      try {
        this.activeTask.cancel();
      } catch {
        // ignore
      }
      this.activeTask = null;
    }

    const { baseSrc, page, rect } = this.parseCurrent();
    if (this.canvasEl.style.display === "none") {
      this.statusEl.style.display = "";
      this.statusEl.classList.remove("is-error");
      this.statusEl.textContent = `正在渲染 ${fileBasename(baseSrc)} 第 ${page} 页…`;
    }

    try {
      const { doc, numPages } = await loadPdfDocument(this.ctx.getCurrentDocPath(), baseSrc);
      if (this.destroyed || seq !== this.renderSeq) return;
      if (this.loadedDoc !== doc) {
        unpinPdfDocument(this.loadedDoc);
        this.loadedDoc = doc;
        pinPdfDocument(doc);
      }
      this.totalPages = numPages;
      this.syncCaptionMeta();

      const availW = this.computeTargetWidth();
      this.lastRenderWidth = availW;
      await renderPdfToCanvas({
        doc,
        pageNumber: page,
        rect: rect ?? null,
        targetCanvas: this.canvasEl,
        targetCssWidth: availW,
        onTask: (t) => {
          this.activeTask = t;
        },
      });
      if (this.destroyed || seq !== this.renderSeq) return;
      this.canvasPopulated = true;
      this.stageEl.style.minHeight = "";
      this.statusEl.style.display = "none";
      this.canvasEl.style.display = "block";
    } catch (err) {
      if (this.destroyed || seq !== this.renderSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/RenderingCancelledException/i.test(msg)) return;
      this.canvasEl.style.display = "none";
      this.statusEl.style.display = "";
      this.statusEl.classList.add("is-error");
      this.statusEl.textContent = `PDF 切片加载失败：${msg}`;
    }
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const nextRoute = parseImageFragment(String(node.attrs.src || ""));
    if (nextRoute.kind !== "pdf_crop") return false;
    const prevSrc = String(this.node.attrs.src || "");
    const nextSrc = String(node.attrs.src || "");
    const prevAlt = String(this.node.attrs.alt || "");
    const nextAlt = String(node.attrs.alt || "");
    this.node = node;
    this.syncCaptionMeta();
    if (prevSrc !== nextSrc) {
      void this.renderSlice();
    } else if (prevAlt !== nextAlt) {
      this.syncCaptionMeta();
    }
    return true;
  }

  selectNode(): void {
    this.dom.classList.add("ProseMirror-selectednode");
  }

  deselectNode(): void {
    this.dom.classList.remove("ProseMirror-selectednode");
  }

  stopEvent(event: Event): boolean {
    return this.dom.contains(event.target as Node);
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    if (this.resizeTimer !== null) {
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.io?.disconnect();
    this.io = null;
    this.ro?.disconnect();
    this.ro = null;
    if (this.activeTask) {
      try {
        this.activeTask.cancel();
      } catch {
        // ignore
      }
      this.activeTask = null;
    }
    this.canvasPopulated = false;
    this.canvasEl.width = 0;
    this.canvasEl.height = 0;
    unpinPdfDocument(this.loadedDoc);
    this.loadedDoc = null;
  }
}
