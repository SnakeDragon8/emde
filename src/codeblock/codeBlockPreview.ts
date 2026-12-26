import type { InspectorSelection, ThemeMode } from "@/types/emde";
import type { MediaDarkOverride } from "@/utils/darkMediaAdapt";
import { ICON_CODE_13, ICON_EYE_13, ICON_MOON_13, ICON_SUN_13 } from "@/utils/icons";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { generateStaticFallbackPng } from "@/viewers/htmlSandboxUtils";
import {
  getCodeBlockPlugin,
  type InteractiveCodeBlockSpec,
  type MountedInteractiveViewer,
} from "./codeBlockPlugins";
import { CODEBLOCK_SCROLL_ROOT_SELECTOR } from "./codeBlockRegistry";

export interface CodeBlockPreviewHost {
  dom: HTMLElement;
  bodyEl: HTMLDivElement;
  cmContainer: HTMLElement;
  previewContainer: HTMLElement;
  cspBadge: HTMLSpanElement;
  getEscBtn: () => HTMLButtonElement | null;
  getToggleBtn: () => HTMLButtonElement | null;
  getDarkAdaptBtn: () => HTMLButtonElement | null;
  isReadOnly: boolean;
  getLang: () => string;
  getInfo: () => string;
  isLiveAttr: () => boolean;
  getCode: () => string;
  getTheme: () => ThemeMode;
  getPos: () => number | undefined;
  getDocPath?: () => string | null;
  getPeerCode?: () => string;
  onReplaceCode?: (nextCode: string) => void;
  onSelectInspector?: (sel: InspectorSelection) => void;
  isCollapsed: () => boolean;
  uncollapseSilently: () => void;
  refreshWrapBtnVisibility: () => void;
  onNotifyInspector: () => void;
  onBeforeShowSource?: () => void;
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
  private previewRenderSeq = 0;
  private lastViewerHeight = 140;
  private activeViewer: MountedInteractiveViewer | null = null;
  private darkOverride: MediaDarkOverride | undefined;

  constructor(host: CodeBlockPreviewHost) {
    this.host = host;
  }

  public get isShowing(): boolean {
    return this.showingPreview;
  }

  public activePlugin(): InteractiveCodeBlockSpec | null {
    return getCodeBlockPlugin(this.host.getLang());
  }

  public isHtmlOrSvg(): boolean {
    return Boolean(this.activePlugin()?.supportsExtract);
  }

  public isPreviewable(): boolean {
    return this.activePlugin() !== null;
  }

  public shouldDefaultPreview(): boolean {
    const spec = this.activePlugin();
    if (!spec) return false;
    return spec.defaultPreview({
      language: this.host.getLang(),
      info: this.host.getInfo(),
      live: this.host.isLiveAttr(),
      hasContent: this.host.getCode().trim().length > 0,
    });
  }

  public get darkAdaptLabel(): string {
    return this.activeViewer?.darkAdapt === "invert" ? "显示原色" : "暗色适配";
  }

  public canToggleDarkAdapt(): boolean {
    const spec = this.activePlugin();
    return Boolean(
      spec?.supportsDarkAdapt &&
        this.showingPreview &&
        this.host.getTheme() === "dark" &&
        (this.activeViewer?.autoDarkCandidate || this.darkOverride !== undefined)
    );
  }

  public deactivateSandbox(): void {
    this.activeViewer?.deactivate?.();
  }

  public setupIntersectionObserver(): void {
    if (!this.isPreviewable()) {
      this.observer?.disconnect();
      this.observer = null;
      return;
    }
    if (typeof IntersectionObserver === "undefined" || this.observer) return;
    const attach = () => {
      if (this.destroyed || !this.host.dom.isConnected || this.observer || !this.isPreviewable()) {
        return;
      }
      const scrollRoot = this.host.dom.closest(CODEBLOCK_SCROLL_ROOT_SELECTOR) as HTMLElement | null;
      const spec = this.activePlugin();
      const margin = this.host.isReadOnly
        ? spec?.id === "html-sandbox"
          ? "320px 0px 320px 0px"
          : "900px 0px 900px 0px"
        : "1600px 0px 1600px 0px";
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
              if (this.activeViewer?.onViewportChange) {
                this.activeViewer.onViewportChange(visible);
              } else if (visible) {
                // Lazy-mount when first scrolled into view; keep mounted afterwards to prevent scroll flicker
                if (!this.activeViewer) {
                  this.renderPreview(false);
                }
                if (!this.activePlugin()?.teardownOffscreen) {
                  this.observer?.disconnect();
                  this.observer = null;
                }
              } else if (this.activePlugin()?.teardownOffscreen) {
                // Freeze exact rendered height right BEFORE tearing down an off-screen iframe so the
                // placeholder skeleton has Δheight === 0px and can NEVER oscillate across rootMargin.
                const measured = this.host.previewContainer.getBoundingClientRect().height;
                if (measured > 20) {
                  this.lastViewerHeight = Math.round(measured);
                }
                this.renderPreview(false);
              }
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

  /** Synchronizes observer, toggle button text, and preview mode when block language/live attrs change dynamically. */
  public syncCapabilities(prevPluginId: string | null, liveChanged: boolean): void {
    const nextSpec = this.activePlugin();
    if (!nextSpec) {
      this.observer?.disconnect();
      this.observer = null;
      if (this.showingPreview) {
        this.setPreviewMode(false, false);
      } else {
        this.cleanupActiveViewer();
        this.refreshDarkAdaptBtn();
      }
      return;
    }

    this.setupIntersectionObserver();
    this.refreshToggleButtonLabel();

    if (prevPluginId !== nextSpec.id || liveChanged) {
      const wantAuto = this.shouldDefaultPreview();
      if (wantAuto) {
        this.setPreviewMode(true, false);
      } else if (this.showingPreview) {
        this.renderPreview(false);
      } else {
        this.refreshDarkAdaptBtn();
      }
    }
  }

  private refreshToggleButtonLabel(): void {
    const toggleBtn = this.host.getToggleBtn();
    if (!toggleBtn) return;
    toggleBtn.innerHTML = this.showingPreview
      ? `${ICON_CODE_13}<span>源码</span>`
      : `${ICON_EYE_13}<span>预览</span>`;
    toggleBtn.title = this.showingPreview ? "查看源码" : "返回预览";
    toggleBtn.setAttribute("aria-label", this.showingPreview ? "源码" : "预览");
  }

  public setPreviewMode(show: boolean, animate = true): void {
    const spec = this.activePlugin();
    const wasShowing = this.showingPreview;
    const nextPreview = Boolean(show && spec);
    const fromHeight = animate ? this.host.bodyEl.getBoundingClientRect().height : 0;
    this.showingPreview = nextPreview;
    const escBtn = this.host.getEscBtn();
    if (escBtn) escBtn.style.display = "none";
    this.host.cspBadge.style.display = "none";

    // Switching preview/source while collapsed automatically unfolds smoothly
    if (this.host.isCollapsed()) {
      this.host.uncollapseSilently();
    }

    this.refreshToggleButtonLabel();
    this.host.refreshWrapBtnVisibility();

    if (this.showingPreview && spec) {
      if (spec.defersVisibilitySwap) {
        const hasWarm = spec.hasWarmCache?.(this.host.getCode(), this.host.getTheme()) ?? false;
        if (this.inViewport || hasWarm) {
          this.renderPreview(animate, fromHeight);
        } else {
          this.host.cmContainer.style.display = "none";
          this.host.previewContainer.style.display = "block";
          this.renderPreview(animate, fromHeight);
        }
        return;
      }
      this.host.cmContainer.style.display = "none";
      this.host.previewContainer.style.display = "block";
      this.renderPreview(animate, fromHeight);
      if (animate) {
        animateHeightTransition(this.host.bodyEl, fromHeight);
        replayViewFadeIn(this.host.previewContainer);
      }
    } else {
      this.previewRenderSeq += 1;
      this.cleanupActiveViewer();
      this.refreshDarkAdaptBtn();
      this.host.previewContainer.innerHTML = "";
      this.host.previewContainer.style.display = "none";
      if (wasShowing) {
        this.host.onBeforeShowSource?.();
      }
      this.host.cmContainer.style.display = "block";
      if (animate) {
        animateHeightTransition(this.host.bodyEl, fromHeight);
        replayViewFadeIn(this.host.cmContainer);
      }
    }
  }

  public toggleDarkAdapt(): void {
    const spec = this.activePlugin();
    if (!spec?.supportsDarkAdapt || !this.showingPreview) return;
    const isInverted = this.activeViewer?.darkAdapt === "invert";
    this.darkOverride = isInverted ? "original" : "invert";
    this.renderPreview(false);
  }

  public onThemeChanged(): void {
    if (this.showingPreview && !this.host.isCollapsed()) {
      if (this.activeViewer?.onThemeChange) {
        this.activeViewer.onThemeChange(this.host.getTheme());
        this.refreshDarkAdaptBtn();
        return;
      }
      this.renderPreview(false);
    } else {
      this.refreshDarkAdaptBtn();
    }
  }

  public onContentChanged(): void {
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

  private cleanupActiveViewer(): void {
    this.activeViewer?.destroy();
    this.activeViewer = null;
  }

  private refreshDarkAdaptBtn(): void {
    const btn = this.host.getDarkAdaptBtn();
    if (!btn) return;
    const spec = this.activePlugin();
    const viewer = this.activeViewer;
    const show = Boolean(
      spec?.supportsDarkAdapt &&
        this.showingPreview &&
        this.host.getTheme() === "dark" &&
        viewer &&
        (viewer.autoDarkCandidate || this.darkOverride !== undefined)
    );
    if (!show || !viewer) {
      btn.style.display = "none";
      return;
    }
    const isInverted = viewer.darkAdapt === "invert";
    btn.style.display = "inline-flex";
    btn.innerHTML = isInverted ? ICON_SUN_13 : ICON_MOON_13;
    btn.title = isInverted ? "显示原色" : "暗色适配";
    btn.setAttribute("aria-label", isInverted ? "显示原色" : "暗色适配");
  }

  private renderPreview(animate = false, fromHeight?: number): void {
    const spec = this.activePlugin();
    const seq = ++this.previewRenderSeq;
    this.cleanupActiveViewer();
    if (!spec) {
      this.refreshDarkAdaptBtn();
      return;
    }

    const hasWarm = spec.hasWarmCache?.(this.host.getCode(), this.host.getTheme()) ?? false;
    // Off-screen skeleton without noisy technical copy (avoids eager WebView2 OOPIF creation off-screen)
    if (!this.inViewport && !hasWarm) {
      this.refreshDarkAdaptBtn();
      this.host.previewContainer.innerHTML = "";
      const skeleton = document.createElement("div");
      skeleton.className = "emde-lazy-skeleton";
      skeleton.style.height = `${this.lastViewerHeight}px`;
      this.host.previewContainer.appendChild(skeleton);
      return;
    }

    const measureFrom = animate ? (fromHeight ?? this.host.bodyEl.getBoundingClientRect().height) : 0;
    this.activeViewer = spec.mountViewer({
      code: this.host.getCode(),
      language: this.host.getLang(),
      info: this.host.getInfo(),
      live: this.host.isLiveAttr(),
      theme: this.host.getTheme(),
      isReadOnly: this.host.isReadOnly,
      previewContainer: this.host.previewContainer,
      cmContainer: this.host.cmContainer,
      bodyEl: this.host.bodyEl,
      cspBadge: this.host.cspBadge,
      escBtn: this.host.getEscBtn(),
      darkAdaptBtn: this.host.getDarkAdaptBtn(),
      inViewport: this.inViewport,
      lastHeight: this.lastViewerHeight,
      animate,
      fromHeight: measureFrom,
      darkOverride: this.darkOverride,
      getDocPath: this.host.getDocPath,
      getPeerCode: this.host.getPeerCode,
      getPos: this.host.getPos,
      onReplaceCode: this.host.onReplaceCode,
      onSelectInspector: this.host.onSelectInspector,
      onHeightChange: (h) => {
        this.lastViewerHeight = h;
      },
      onNotifyInspector: () => this.host.onNotifyInspector(),
      onDoubleClickToSource: () => {
        this.setPreviewMode(false);
        this.host.onFocusCode();
      },
      isStillActive: () =>
        !this.destroyed &&
        seq === this.previewRenderSeq &&
        this.showingPreview &&
        !this.host.isCollapsed() &&
        this.host.dom.isConnected,
    });
    this.refreshDarkAdaptBtn();
  }

  public destroy(): void {
    this.destroyed = true;
    ++this.previewRenderSeq;
    if (this.attachRaf) {
      cancelAnimationFrame(this.attachRaf);
      this.attachRaf = 0;
    }
    this.cleanupActiveViewer();
    this.observer?.disconnect();
    this.observer = null;
  }
}
