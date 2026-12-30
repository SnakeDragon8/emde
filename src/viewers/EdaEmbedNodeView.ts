import type { Node as PMNode } from "prosemirror-model";
import type { EditorView, NodeView } from "prosemirror-view";
import type { ContextMenuEntry, InspectorSelection, ThemeMode } from "@/types/emde";
import { parseImageFragment } from "@/editor/markdownRoundtrip";
import { isolateAtomNodeView } from "@/editor/nodeViewGuards";
import { bridge } from "@/services/bridge";
import {
  loadLocalEdaBytes,
  parseEdaFragmentParams,
  type EasyEdaDocumentInfo,
  type ParsedEdaFragment,
} from "@/services/edaHelper";
import {
  mountSandboxedEdaViewer,
  type SandboxedEdaViewerClient,
} from "@/services/edaSandboxBridge";
import { mountScrollPassthroughHost, type ScrollPassthroughHandle } from "./scrollPassthroughHost";

export interface EdaEmbedContext {
  getCurrentDocPath: () => string | null;
  getTheme: () => ThemeMode;
  onSelectInspector: (sel: InspectorSelection) => void;
  onOpenLightboxImage?: (src: string, alt: string) => void;
  onTrackSymbol?: (symbolName: string) => void;
  onFindReferences?: (query: { symbol: string; file?: string }) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuEntry[]) => void;
}

let edaEmbedSeq = 0;

// Single shared theme observer across all mounted EasyEDA embeds (prevents N MutationObservers on <html>)
const activeEdaEmbeds = new Set<EdaEmbedNodeView>();
let sharedEdaThemeObserver: MutationObserver | null = null;

function registerEdaThemeSync(view: EdaEmbedNodeView): void {
  activeEdaEmbeds.add(view);
  if (
    !sharedEdaThemeObserver &&
    typeof MutationObserver !== "undefined" &&
    typeof document !== "undefined"
  ) {
    sharedEdaThemeObserver = new MutationObserver(() => {
      const attr = document.documentElement.getAttribute("data-theme");
      const next: ThemeMode = attr === "dark" ? "dark" : attr === "sepia" ? "sepia" : "light";
      for (const instance of activeEdaEmbeds) {
        instance.syncThemeFromDocument(next);
      }
    });
    sharedEdaThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
}

function unregisterEdaThemeSync(view: EdaEmbedNodeView): void {
  activeEdaEmbeds.delete(view);
  if (activeEdaEmbeds.size === 0 && sharedEdaThemeObserver) {
    sharedEdaThemeObserver.disconnect();
    sharedEdaThemeObserver = null;
  }
}

export class EdaEmbedNodeView implements NodeView {
  dom: HTMLElement;
  private node: PMNode;
  private ctx: EdaEmbedContext;

  private liveBarEl: HTMLDivElement;
  private sheetSelectEl: HTMLSelectElement;
  private fitBtn: HTMLButtonElement;
  private escBtn: HTMLButtonElement;
  private exportBtn: HTMLButtonElement;
  private exitLiveBtn: HTMLButtonElement;

  private stageEl: HTMLDivElement;
  private floatToolsEl: HTMLDivElement;
  private invertBtn: HTMLButtonElement;
  private enterLiveBtn: HTMLButtonElement;
  private statusEl: HTMLDivElement;
  private fallbackWrap: HTMLDivElement;
  private fallbackImg: HTMLImageElement;
  private iframeShell: HTMLDivElement;

  private capTitleEl: HTMLSpanElement;
  private chipsEl: HTMLDivElement;
  private capSourceTextEl: HTMLSpanElement;

  private api: SandboxedEdaViewerClient | null = null;
  private passthrough: ScrollPassthroughHandle | null = null;
  private exportResetTimer: number | null = null;
  private liveMode = false;
  private invertStaticInDark = false;
  private activated = false;
  private destroyed = false;
  private loadSeq = 0;
  private currentTheme: ThemeMode;

  constructor(
    node: PMNode,
    _view: EditorView,
    _getPos: () => number | undefined,
    ctx: EdaEmbedContext
  ) {
    this.node = node;
    this.ctx = ctx;
    this.currentTheme = ctx.getTheme();

    this.dom = document.createElement("div");
    this.dom.className = "emde-diagram-embed emde-eda-embed";
    this.dom.setAttribute("data-testid", "emde-eda-embed");
    isolateAtomNodeView(this.dom, () => this.activated);

    // Compact live-mode control strip (hidden while showing clean static schematic figure)
    this.liveBarEl = document.createElement("div");
    this.liveBarEl.className = "emde-eda-live-bar";
    this.liveBarEl.style.display = "none";
    this.liveBarEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    const liveLeft = document.createElement("div");
    liveLeft.className = "emde-eda-live-group";

    this.sheetSelectEl = document.createElement("select");
    this.sheetSelectEl.className = "emde-eda-sheet-select";
    this.sheetSelectEl.setAttribute("aria-label", "切换图纸");
    this.sheetSelectEl.style.display = "none";
    this.sheetSelectEl.addEventListener("change", () => {
      const nodeId = this.sheetSelectEl.value;
      if (this.api && nodeId) {
        void this.api.open(nodeId).then(() => this.api?.fit()).catch(() => {});
      }
    });
    liveLeft.appendChild(this.sheetSelectEl);

    this.fitBtn = document.createElement("button");
    this.fitBtn.type = "button";
    this.fitBtn.className = "emde-eda-live-btn";
    this.fitBtn.textContent = "适应视图";
    this.fitBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.api?.fit().catch(() => {});
    });
    liveLeft.appendChild(this.fitBtn);
    this.liveBarEl.appendChild(liveLeft);

    const liveRight = document.createElement("div");
    liveRight.className = "emde-eda-live-group";

    this.escBtn = document.createElement("button");
    this.escBtn.type = "button";
    this.escBtn.className = "emde-eda-live-btn";
    this.escBtn.textContent = "Esc 退出滚轮";
    this.escBtn.style.display = "none";
    this.escBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.passthrough?.deactivate();
    });
    liveRight.appendChild(this.escBtn);

    this.exportBtn = document.createElement("button");
    this.exportBtn.type = "button";
    this.exportBtn.className = "emde-eda-live-btn";
    this.exportBtn.textContent = "保存快照";
    this.exportBtn.title = "导出当前原理图高清 PNG 作为静态图与离线文档底图";
    this.exportBtn.style.display = "none";
    this.exportBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.exportStaticFallback();
    });
    liveRight.appendChild(this.exportBtn);

    this.exitLiveBtn = document.createElement("button");
    this.exitLiveBtn.type = "button";
    this.exitLiveBtn.className = "emde-eda-live-btn is-primary";
    this.exitLiveBtn.textContent = "退出交互";
    this.exitLiveBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.switchToStatic();
    });
    liveRight.appendChild(this.exitLiveBtn);

    this.liveBarEl.appendChild(liveRight);
    this.dom.appendChild(this.liveBarEl);

    // Visual stage
    this.stageEl = document.createElement("div");
    this.stageEl.className = "emde-eda-stage";

    // Floating glass toolbar (static mode hover)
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
    zoomBtn.title = "全屏灯箱查看原理图";
    zoomBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.fallbackImg.src) {
        this.ctx.onOpenLightboxImage?.(
          this.fallbackImg.src,
          String(this.node.attrs.alt || "原理图")
        );
      }
    });
    this.floatToolsEl.appendChild(zoomBtn);

    this.invertBtn = document.createElement("button");
    this.invertBtn.type = "button";
    this.invertBtn.className = "emde-pdf-tool-btn emde-pdf-dark-only";
    this.invertBtn.textContent = "反色";
    this.invertBtn.title = "暗色主题下切换静态原理图柔光反色 / 原色";
    this.invertBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.invertStaticInDark = !this.invertStaticInDark;
      this.syncStaticInvertAttr();
    });
    this.floatToolsEl.appendChild(this.invertBtn);

    this.enterLiveBtn = document.createElement("button");
    this.enterLiveBtn.type = "button";
    this.enterLiveBtn.className = "emde-pdf-tool-btn is-primary";
    this.enterLiveBtn.setAttribute("data-testid", "emde-eda-toggle-live");
    this.enterLiveBtn.textContent = "交互原理图";
    this.enterLiveBtn.title = "离线加载交互式原理图（可缩放、切换图纸与定位器件）";
    this.enterLiveBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.mountLiveViewer();
    });
    this.floatToolsEl.appendChild(this.enterLiveBtn);

    this.stageEl.appendChild(this.floatToolsEl);

    this.statusEl = document.createElement("div");
    this.statusEl.className = "emde-eda-status";
    this.statusEl.style.display = "none";
    this.stageEl.appendChild(this.statusEl);

    this.fallbackWrap = document.createElement("div");
    this.fallbackWrap.className = "emde-eda-fallback";
    this.fallbackWrap.title = "单击打开网表工作台 · 双击全屏放大";
    this.fallbackImg = document.createElement("img");
    this.fallbackImg.className = "emde-eda-fallback-img";
    this.fallbackImg.loading = "lazy";
    this.fallbackImg.draggable = false;
    this.fallbackImg.addEventListener("load", () => {
      this.fallbackImg.style.display = "block";
    });
    this.fallbackImg.addEventListener("error", () => {
      this.fallbackImg.style.display = "none";
      if (!this.liveMode && !this.destroyed) {
        this.statusEl.style.display = "";
        this.statusEl.classList.remove("is-error");
        this.statusEl.textContent = "尚无静态原理图快照 — 点击右上角「交互原理图」加载并保存快照";
      }
    });
    this.fallbackWrap.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openProjectOverview();
    });
    this.fallbackWrap.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.fallbackImg.src && this.fallbackImg.style.display !== "none") {
        this.ctx.onOpenLightboxImage?.(
          this.fallbackImg.src,
          String(this.node.attrs.alt || "原理图")
        );
      }
    });
    this.fallbackWrap.addEventListener("contextmenu", (e) => {
      if (!this.ctx.onOpenContextMenu) return;
      e.preventDefault();
      e.stopPropagation();
      this.ctx.onOpenContextMenu(e.clientX, e.clientY, [
        {
          id: "eda-enter-live",
          label: "进入交互原理图",
          run: () => void this.mountLiveViewer(),
        },
        {
          id: "eda-open-overview",
          label: "在右侧栏打开网表工作台",
          run: () => this.openProjectOverview(),
        },
        {
          id: "eda-lightbox",
          label: "全屏放大查看",
          run: () => {
            if (this.fallbackImg.src) {
              this.ctx.onOpenLightboxImage?.(
                this.fallbackImg.src,
                String(this.node.attrs.alt || "原理图")
              );
            }
          },
        },
      ]);
    });
    this.fallbackWrap.appendChild(this.fallbackImg);
    this.stageEl.appendChild(this.fallbackWrap);

    this.iframeShell = document.createElement("div");
    this.iframeShell.className = "emde-eda-iframe-shell";
    this.iframeShell.style.display = "none";
    this.stageEl.appendChild(this.iframeShell);

    this.dom.appendChild(this.stageEl);

    // Bottom quiet academic/engineering caption bar
    const caption = document.createElement("div");
    caption.className = "emde-eda-caption";
    caption.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    const capLeft = document.createElement("div");
    capLeft.className = "emde-eda-cap-left";

    this.capTitleEl = document.createElement("span");
    this.capTitleEl.className = "emde-eda-cap-title";
    capLeft.appendChild(this.capTitleEl);

    this.chipsEl = document.createElement("div");
    this.chipsEl.className = "emde-eda-focus-chips";
    capLeft.appendChild(this.chipsEl);

    caption.appendChild(capLeft);

    const srcBtn = document.createElement("button");
    srcBtn.type = "button";
    srcBtn.className = "emde-pdf-cap-src";
    srcBtn.title = "点击在右侧网表工作台浏览全部器件与网络";
    srcBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openProjectOverview();
    });

    const edaTag = document.createElement("span");
    edaTag.className = "emde-eda-tag";
    edaTag.textContent = "EDA";
    srcBtn.appendChild(edaTag);

    this.capSourceTextEl = document.createElement("span");
    this.capSourceTextEl.className = "emde-pdf-cap-src-text";
    srcBtn.appendChild(this.capSourceTextEl);

    caption.appendChild(srcBtn);
    this.dom.appendChild(caption);

    this.syncStaticInvertAttr();
    this.syncMeta();
    registerEdaThemeSync(this);
  }

  syncThemeFromDocument(next: ThemeMode): void {
    if (this.destroyed || next === this.currentTheme) return;
    this.currentTheme = next;
    void this.api?.setTheme(next === "dark" ? "dark" : "light").catch(() => {});
  }

  private parsed(): { baseSrc: string; eda: ParsedEdaFragment | null } {
    const rawSrc = String(this.node.attrs.src || "");
    const route = parseImageFragment(rawSrc);
    const eda = route.kind === "eda" ? parseEdaFragmentParams(route.rawFragment) : null;
    return { baseSrc: route.baseSrc, eda };
  }

  private syncStaticInvertAttr(): void {
    this.dom.setAttribute("data-eda-invert", this.invertStaticInDark ? "auto" : "off");
    this.invertBtn.textContent = this.invertStaticInDark ? "原色" : "反色";
  }

  private syncMeta(): void {
    const { baseSrc, eda } = this.parsed();
    const alt = String(this.node.attrs.alt || "").trim();
    const fileLabel = eda?.edaFile.split("/").pop() || "EasyEDA";
    const docSuffix = eda?.doc ? ` · ${eda.doc}` : "";
    this.capTitleEl.textContent = alt || fileLabel;
    this.capTitleEl.title = alt || fileLabel;
    this.capSourceTextEl.textContent = `${fileLabel}${docSuffix}`;
    this.dom.setAttribute("data-eda-file", eda?.edaFile || "");

    this.chipsEl.textContent = "";
    const focusList = eda?.focus ?? [];
    for (const des of focusList) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "emde-eda-chip";
      chip.setAttribute("data-testid", `emde-eda-chip-${des}`);
      chip.textContent = des;
      chip.title = `查看 ${des} 引脚与网络并在原理图中定位`;
      chip.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.focusDesignator(des);
      });
      this.chipsEl.appendChild(chip);
    }

    if (baseSrc) {
      const url = bridge.resolveAssetUrl(this.ctx.getCurrentDocPath(), baseSrc);
      this.fallbackImg.src = url;
      this.fallbackImg.alt = alt || fileLabel;
    } else {
      this.fallbackImg.style.display = "none";
      if (!this.liveMode) {
        void this.mountLiveViewer();
      }
    }
  }

  private openProjectOverview(): void {
    const { eda } = this.parsed();
    this.ctx.onSelectInspector({
      kind: "eda",
      projectHint: eda?.edaFile ?? null,
      autoOpen: true,
      onHighlightInViewer: (desList: string[]) => {
        if (!this.liveMode) {
          void this.mountLiveViewer(desList);
        } else if (this.api) {
          void Promise.resolve(this.api.selectByDesignators(desList)).catch(() => {});
        }
      },
      onTrackSymbol: this.ctx.onTrackSymbol,
      onFindReferences: this.ctx.onFindReferences,
    });
  }

  private async focusDesignator(designator: string): Promise<void> {
    const { eda } = this.parsed();
    if (this.api) {
      try {
        await this.api.selectByDesignators([designator]);
      } catch {
        // ignore if sheet doesn't contain designator
      }
    }
    this.ctx.onSelectInspector({
      kind: "eda",
      designator,
      projectHint: eda?.edaFile ?? null,
      autoOpen: true,
      onHighlightInViewer: (desList: string[]) => {
        if (!this.liveMode) {
          void this.mountLiveViewer(desList);
        } else if (this.api) {
          void Promise.resolve(this.api.selectByDesignators(desList)).catch(() => {});
        }
      },
      onTrackSymbol: this.ctx.onTrackSymbol,
      onFindReferences: this.ctx.onFindReferences,
    });
  }

  private switchToStatic(): void {
    this.liveMode = false;
    this.activated = false;
    this.api?.destroy();
    this.api = null;
    this.passthrough?.destroy();
    this.passthrough = null;
    this.iframeShell.textContent = "";
    this.iframeShell.style.display = "none";
    this.liveBarEl.style.display = "none";
    this.floatToolsEl.style.display = "";
    this.fallbackWrap.style.display = "";
    this.exportBtn.style.display = "none";
    this.escBtn.style.display = "none";
    this.sheetSelectEl.style.display = "none";
    this.statusEl.style.display = "none";
  }

  private populateSheetSelector(docs: EasyEdaDocumentInfo[], activeNodeId?: string): void {
    this.sheetSelectEl.textContent = "";
    if (docs.length <= 1) {
      this.sheetSelectEl.style.display = "none";
      return;
    }
    for (const d of docs) {
      const opt = document.createElement("option");
      opt.value = d.nodeId;
      opt.textContent = d.title || d.docType;
      if (d.nodeId === activeNodeId) opt.selected = true;
      this.sheetSelectEl.appendChild(opt);
    }
    this.sheetSelectEl.style.display = "";
  }

  private async mountLiveViewer(overrideFocus?: string[]): Promise<void> {
    const { eda } = this.parsed();
    if (!eda) return;
    const seq = ++this.loadSeq;
    this.liveMode = true;
    this.liveBarEl.style.display = "";
    this.floatToolsEl.style.display = "none";
    this.fallbackWrap.style.display = "none";
    this.iframeShell.style.display = "block";
    this.statusEl.style.display = "";
    this.statusEl.classList.remove("is-error");
    this.statusEl.textContent = `正在离线加载 ${eda.edaFile.split("/").pop() || eda.edaFile}…`;

    // Recreate sandboxed iframe cleanly (strict opaque null origin, postMessage RPC only)
    this.api?.destroy();
    this.api = null;
    this.passthrough?.destroy();
    this.passthrough = null;
    this.iframeShell.textContent = "";
    const iframe = document.createElement("iframe");
    iframe.className = "emde-eda-iframe";
    iframe.title = String(this.node.attrs.alt || eda.edaFile);
    const viewerTheme = this.currentTheme === "dark" ? "dark" : "light";

    this.passthrough = mountScrollPassthroughHost({
      container: this.iframeShell,
      content: iframe,
      overlayId: `eda-${++edaEmbedSeq}`,
      escBtn: this.escBtn,
      onActiveChange: (active) => {
        this.activated = active;
      },
    });

    try {
      const api = await mountSandboxedEdaViewer({
        iframe,
        initialTheme: viewerTheme,
      });
      if (this.destroyed || seq !== this.loadSeq) {
        api.destroy();
        return;
      }
      this.api = api;

      const { bytes, fileName, relPath } = await loadLocalEdaBytes(
        this.ctx.getCurrentDocPath(),
        eda.edaFile
      );
      if (this.destroyed || seq !== this.loadSeq) return;

      await api.loadProject(bytes, fileName, relPath);
      if (this.destroyed || seq !== this.loadSeq) return;

      await api.setTheme(this.currentTheme === "dark" ? "dark" : "light");

      const docs = await api.listDocuments();
      if (this.destroyed || seq !== this.loadSeq) return;
      let openedId: string | undefined;
      if (eda.doc && docs.length > 0) {
        const want = eda.doc.toLowerCase();
        const match =
          docs.find((d) => d.title.toLowerCase() === want) ||
          docs.find((d) => d.title.toLowerCase().includes(want)) ||
          docs.find((d) => d.docType.toLowerCase() === want);
        if (match) {
          openedId = match.nodeId;
          await api.open(match.nodeId);
        }
      }
      this.populateSheetSelector(docs, openedId ?? docs[0]?.nodeId);

      const targets = overrideFocus ?? eda.focus;
      if (targets.length > 0) {
        await api.selectByDesignators(targets);
      } else {
        await api.fit();
      }

      if (this.destroyed || seq !== this.loadSeq) return;
      this.statusEl.style.display = "none";
      this.exportBtn.style.display = this.parsed().baseSrc ? "" : "none";
    } catch (err) {
      if (this.destroyed || seq !== this.loadSeq) return;
      this.statusEl.style.display = "";
      this.statusEl.classList.add("is-error");
      this.statusEl.textContent = `嘉立创原理图加载失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private async exportStaticFallback(): Promise<void> {
    const { baseSrc } = this.parsed();
    if (!this.api || !baseSrc) return;
    this.exportBtn.disabled = true;
    this.exportBtn.textContent = "导出中…";
    try {
      const exported = await this.api.exportImage({
        format: "png",
        width: 1800,
        pixelRatio: 1,
      });
      await bridge.saveEdaFallbackPng(this.ctx.getCurrentDocPath(), baseSrc, exported.dataURL);
      const freshUrl = bridge.resolveAssetUrl(this.ctx.getCurrentDocPath(), baseSrc);
      this.fallbackImg.src = `${freshUrl}${freshUrl.includes("?") ? "&" : "?"}t=${Date.now()}`;
      this.exportBtn.textContent = "已保存";
      if (this.exportResetTimer !== null) window.clearTimeout(this.exportResetTimer);
      this.exportResetTimer = window.setTimeout(() => {
        this.exportResetTimer = null;
        if (!this.destroyed) {
          this.exportBtn.textContent = "保存快照";
          this.exportBtn.disabled = false;
        }
      }, 1400);
    } catch (err) {
      this.statusEl.style.display = "";
      this.statusEl.classList.add("is-error");
      this.statusEl.textContent = `保存快照失败：${err instanceof Error ? err.message : String(err)}`;
      this.exportBtn.textContent = "保存快照";
      this.exportBtn.disabled = false;
    }
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const nextRoute = parseImageFragment(String(node.attrs.src || ""));
    if (nextRoute.kind !== "eda") return false;
    const prevSrc = String(this.node.attrs.src || "");
    const nextSrc = String(node.attrs.src || "");
    this.node = node;
    const nextTheme = this.ctx.getTheme();
    if (nextTheme !== this.currentTheme) {
      this.currentTheme = nextTheme;
      void this.api?.setTheme(nextTheme === "dark" ? "dark" : "light").catch(() => {});
    }
    if (prevSrc !== nextSrc) {
      this.syncMeta();
      if (this.liveMode) {
        void this.mountLiveViewer();
      }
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
    if (this.exportResetTimer !== null) {
      window.clearTimeout(this.exportResetTimer);
      this.exportResetTimer = null;
    }
    unregisterEdaThemeSync(this);
    this.api?.destroy();
    this.api = null;
    this.passthrough?.destroy();
    this.passthrough = null;
    this.iframeShell.textContent = "";
  }
}
