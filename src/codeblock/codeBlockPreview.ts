import type { ThemeMode } from "@/types/emde";
import type { MediaDarkOverride } from "@/utils/darkMediaAdapt";
import { ICON_CODE_13, ICON_EYE_13, ICON_MOON_13, ICON_SUN_13 } from "@/utils/icons";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { generateStaticFallbackPng } from "@/viewers/htmlSandboxUtils";
import { CODEBLOCK_SCROLL_ROOT_SELECTOR } from "./codeBlockRegistry";
import { mountHtmlSandboxPreview, type HtmlSandboxHandle } from "./htmlSandboxPreview";
import { getCachedMermaidSvg, mountMermaidSvgInto, renderMermaidToSvg } from "./mermaidPreview";

export interface CodeBlockPreviewHost {
  dom: HTMLElement;
  bodyEl: HTMLDivElement;
  cmContainer: HTMLElement;
  previewContainer: HTMLElement;
  cspBadge: HTMLSpanElement;
  escBtn: HTMLButtonElement | null;
  toggleBtn: HTMLButtonElement | null;
  darkAdaptBtn: HTMLButtonElement | null;
  isReadOnly: boolean;
  getLang: () => string;
  getCode: () => string;
  getTheme: () => ThemeMode;
  getPos: () => number | undefined;
  isCollapsed: () => boolean;
  uncollapseSilently: () => void;
  refreshWrapBtnVisibility: () => void;
  onNotifyInspector: () => void;
  onFocusCode: () => void;
  onExtractDiagram: (
    pos: number,
    lang: "html" | "svg",
    code: string,
    pngBase64: string | null
  ) => Promise<void>;
}

export class CodeBlockPreviewController {
  private host: CodeBlockPreviewHost;
  private showingPreview = false;
  private inViewport = typeof IntersectionObserver === "undefined";
  private destroyed = false;
  private observer: IntersectionObserver | null = null;
  private attachRaf = 0;
  private mermaidCache: { key: string; svg: string } | null = null;
  private previewRenderSeq = 0;
  private lastSandboxHeight = 140;
  private sandboxHandle: HtmlSandboxHandle | null = null;
  private darkOverride: MediaDarkOverride | undefined;

  constructor(host: CodeBlockPreviewHost) {
    this.host = host;
  }

  public get isShowing(): boolean {
    return this.showingPreview;
  }

  public isHtmlOrSvg(): boolean {
    const l = this.host.getLang();
    return l === "html" || l === "svg";
  }

  public isPreviewable(): boolean {
    return this.isHtmlOrSvg() || this.host.getLang() === "mermaid";
  }

  public get darkAdaptLabel(): string {
    return this.sandboxHandle?.darkAdapt === "invert" ? "显示原色" : "暗色适配";
  }

  public canToggleDarkAdapt(): boolean {
    return (
      this.isHtmlOrSvg() &&
      this.showingPreview &&
      this.host.getTheme() === "dark" &&
      Boolean(this.sandboxHandle?.autoDarkCandidate || this.darkOverride !== undefined)
    );
  }

  public deactivateSandbox(): void {
    this.sandboxHandle?.deactivate();
  }

  public setupIntersectionObserver(): void {
    if (!this.isPreviewable() || typeof IntersectionObserver === "undefined") return;
    const attach = () => {
      if (this.destroyed || !this.host.dom.isConnected || this.observer) return;
      const scrollRoot = this.host.dom.closest(CODEBLOCK_SCROLL_ROOT_SELECTOR) as HTMLElement | null;
      const margin = this.host.isReadOnly ? "320px 0px 320px 0px" : "900px 0px 900px 0px";
      this.observer = new IntersectionObserver(
        (entries) => {
          // Ignore transient callbacks while a container (such as sidebar Rendered mode) is hidden via `display: none`
          // so live previews stay warm without destroying & recreating WebView2 sandbox iframes on toggle.
          if (this.destroyed || (scrollRoot && scrollRoot.clientHeight === 0)) return;
          const entry = entries[entries.length - 1];
          if (!entry) return;
          const visible = entry.isIntersecting;
          if (visible !== this.inViewport) {
            this.inViewport = visible;
            if (this.showingPreview && !this.host.isCollapsed()) {
              this.renderPreview(false);
            }
          }
        },
        { root: scrollRoot, rootMargin: margin }
      );
      this.observer.observe(this.host.dom);
    };
    queueMicrotask(() => {
      if (this.destroyed) return;
      if (this.host.dom.isConnected) attach();
      else {
        this.attachRaf = requestAnimationFrame(() => {
          this.attachRaf = 0;
          if (!this.destroyed) attach();
        });
      }
    });
  }

  public setPreviewMode(show: boolean, animate = true): void {
    const nextPreview = show && this.isPreviewable();
    const fromHeight = animate ? this.host.bodyEl.getBoundingClientRect().height : 0;
    this.showingPreview = nextPreview;
    if (this.host.escBtn) this.host.escBtn.style.display = "none";
    this.host.cspBadge.style.display = "none";

    // Switching preview/source while collapsed automatically unfolds smoothly
    if (this.host.isCollapsed()) {
      this.host.uncollapseSilently();
    }

    if (this.host.toggleBtn) {
      this.host.toggleBtn.innerHTML = this.showingPreview
        ? `${ICON_CODE_13}<span>源码</span>`
        : `${ICON_EYE_13}<span>预览</span>`;
      this.host.toggleBtn.title = this.showingPreview ? "查看源码" : "返回预览";
      this.host.toggleBtn.setAttribute("aria-label", this.showingPreview ? "源码" : "预览");
    }
    this.host.refreshWrapBtnVisibility();

    if (this.showingPreview) {
      if (this.host.getLang() === "mermaid") {
        // Zero-flicker Mermaid handoff: uses synchronous SVG cache when unchanged,
        // or pre-renders off-screen BEFORE hiding CodeMirror when edited!
        const cachedSvg = getCachedMermaidSvg(this.host.getCode(), this.host.getTheme());
        if (this.inViewport || cachedSvg !== undefined) {
          this.renderMermaidPreview(animate, fromHeight);
        } else {
          this.host.cmContainer.style.display = "none";
          this.host.previewContainer.style.display = "block";
          this.renderPreview(animate);
        }
        return;
      }
      this.host.cmContainer.style.display = "none";
      this.host.previewContainer.style.display = "block";
      this.renderPreview(animate);
      if (animate) {
        animateHeightTransition(this.host.bodyEl, fromHeight);
        replayViewFadeIn(this.host.previewContainer);
      }
    } else {
      this.previewRenderSeq += 1;
      this.cleanupSandboxListeners();
      this.refreshDarkAdaptBtn();
      this.host.previewContainer.innerHTML = "";
      this.host.previewContainer.style.display = "none";
      this.host.cmContainer.style.display = "block";
      if (animate) {
        animateHeightTransition(this.host.bodyEl, fromHeight);
        replayViewFadeIn(this.host.cmContainer);
      }
    }
  }

  public toggleDarkAdapt(): void {
    if (!this.isHtmlOrSvg() || !this.showingPreview) return;
    const isInverted = this.sandboxHandle?.darkAdapt === "invert";
    this.darkOverride = isInverted ? "original" : "invert";
    this.renderPreview(false);
  }

  public onThemeChanged(): void {
    this.mermaidCache = null;
    if (this.showingPreview && !this.host.isCollapsed()) {
      this.renderPreview(false);
    } else {
      this.refreshDarkAdaptBtn();
    }
  }

  public onContentChanged(): void {
    this.mermaidCache = null;
    if (this.showingPreview && !this.host.isCollapsed()) {
      this.renderPreview(false);
    }
  }

  public ensureRenderedWhenUncollapsed(): void {
    if (this.host.previewContainer.childElementCount === 0) {
      this.renderPreview(false);
    }
  }

  public async triggerExtract(): Promise<void> {
    const pos = this.host.getPos();
    if (pos === undefined || !this.isHtmlOrSvg()) return;
    const lang = this.host.getLang() as "html" | "svg";
    const code = this.host.getCode();
    const pngBase64 = await generateStaticFallbackPng(code, lang, lang.toUpperCase());
    await this.host.onExtractDiagram(pos, lang, code, pngBase64);
  }

  private cleanupSandboxListeners(): void {
    this.sandboxHandle?.destroy();
    this.sandboxHandle = null;
  }

  private refreshDarkAdaptBtn(): void {
    const btn = this.host.darkAdaptBtn;
    if (!btn) return;
    const handle = this.sandboxHandle;
    const show =
      this.isHtmlOrSvg() &&
      this.showingPreview &&
      this.host.getTheme() === "dark" &&
      Boolean(handle && (handle.autoDarkCandidate || this.darkOverride !== undefined));
    if (!show || !handle) {
      btn.style.display = "none";
      return;
    }
    const isInverted = handle.darkAdapt === "invert";
    btn.style.display = "inline-flex";
    btn.innerHTML = isInverted ? ICON_SUN_13 : ICON_MOON_13;
    btn.title = isInverted ? "显示原色" : "暗色适配";
    btn.setAttribute("aria-label", isInverted ? "显示原色" : "暗色适配");
  }

  private renderPreview(animate = false): void {
    this.cleanupSandboxListeners();

    // Off-screen skeleton without noisy technical copy (avoids eager WebView2 OOPIF creation off-screen)
    if (!this.inViewport) {
      this.refreshDarkAdaptBtn();
      this.host.previewContainer.innerHTML = "";
      const skeleton = document.createElement("div");
      skeleton.className = "emde-lazy-skeleton";
      skeleton.style.height = `${this.lastSandboxHeight}px`;
      this.host.previewContainer.appendChild(skeleton);
      return;
    }

    if (this.host.getLang() === "mermaid") {
      this.refreshDarkAdaptBtn();
      this.renderMermaidPreview(animate, this.host.bodyEl.getBoundingClientRect().height);
      return;
    }

    this.host.previewContainer.innerHTML = "";
    if (this.isHtmlOrSvg()) {
      this.sandboxHandle = mountHtmlSandboxPreview({
        code: this.host.getCode(),
        lang: this.host.getLang() as "html" | "svg",
        theme: this.host.getTheme(),
        darkOverride: this.darkOverride,
        previewContainer: this.host.previewContainer,
        cspBadge: this.host.cspBadge,
        escBtn: this.host.escBtn,
        initialHeight: this.lastSandboxHeight,
        onHeightChange: (h) => {
          this.lastSandboxHeight = h;
        },
        onNotifyInspector: () => this.host.onNotifyInspector(),
        onDoubleClickToSource: () => {
          this.setPreviewMode(false);
          this.host.onFocusCode();
        },
      });
    }
    this.refreshDarkAdaptBtn();
  }

  private mountMermaidSvg(svgHtml: string, isError: boolean, animate: boolean, fromHeight: number): void {
    mountMermaidSvgInto({
      previewContainer: this.host.previewContainer,
      cmContainer: this.host.cmContainer,
      bodyEl: this.host.bodyEl,
      svgHtml,
      isError,
      animate,
      fromHeight,
      onDoubleClickToSource: () => {
        this.setPreviewMode(false);
        this.host.onFocusCode();
      },
    });
  }

  private renderMermaidPreview(animate = false, fromHeight = 0): void {
    const seq = ++this.previewRenderSeq;
    const theme = this.host.getTheme();
    const code = this.host.getCode();
    const cacheKey = `${theme}\0${code}`;

    // Instant 0ms synchronous path when SVG is already cached locally or globally -> ZERO blank flash!
    if (this.mermaidCache && this.mermaidCache.key === cacheKey) {
      this.mountMermaidSvg(this.mermaidCache.svg, false, animate, fromHeight);
      return;
    }
    const sharedCached = getCachedMermaidSvg(code, theme);
    if (sharedCached !== undefined) {
      this.mermaidCache = { key: cacheKey, svg: sharedCached };
      this.mountMermaidSvg(sharedCached, false, animate, fromHeight);
      return;
    }

    if (!animate) {
      this.host.cmContainer.style.display = "none";
      this.host.previewContainer.style.display = "block";
    }

    void (async () => {
      try {
        const svg = await renderMermaidToSvg(code, theme);
        if (
          this.destroyed ||
          seq !== this.previewRenderSeq ||
          !this.showingPreview ||
          this.host.isCollapsed() ||
          !this.host.dom.isConnected
        ) {
          return;
        }
        this.mermaidCache = { key: cacheKey, svg };
        const liveFromHeight = animate ? this.host.bodyEl.getBoundingClientRect().height : 0;
        this.mountMermaidSvg(svg, false, animate, liveFromHeight);
      } catch (err) {
        if (
          this.destroyed ||
          seq !== this.previewRenderSeq ||
          !this.showingPreview ||
          this.host.isCollapsed() ||
          !this.host.dom.isConnected
        ) {
          return;
        }
        const liveFromHeight = animate ? this.host.bodyEl.getBoundingClientRect().height : 0;
        this.mountMermaidSvg(String(err), true, animate, liveFromHeight);
      }
    })();
  }

  public destroy(): void {
    this.destroyed = true;
    ++this.previewRenderSeq;
    if (this.attachRaf) {
      cancelAnimationFrame(this.attachRaf);
      this.attachRaf = 0;
    }
    this.cleanupSandboxListeners();
    this.observer?.disconnect();
    this.observer = null;
  }
}
