import { CodeInteractions, type CodeInteractionContext } from "./codeInteractions";
import { EditorState, Compartment } from "@codemirror/state";
import {
  EditorView as CMView,
  drawSelection,
  highlightActiveLine,
  keymap as cmKeymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { exitCode } from "prosemirror-commands";
import { closeHistory, undo as pmUndo, redo as pmRedo } from "prosemirror-history";
import { Selection, TextSelection } from "prosemirror-state";
import type { Node as PMNode } from "prosemirror-model";
import type { EditorView as PMView, NodeView } from "prosemirror-view";
import type {
  AnchorCheckResult,
  F8HighlightEntry,
  InspectorSelection,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { isTauriRuntime } from "@/services/bridge";
import {
  createF8HighlightExtension,
  setF8HighlightsEffect,
} from "./f8Highlight";
import {
  createInactiveRegionsExtension,
  setInactiveRegionsEffect,
} from "./inactiveRegions";
import { notifySemanticsRefresh, syncCodeSemantics } from "./codeSemantics";
import { buildCodeSurfaceLanguageExtension, isCLikeLang, syncTreeSitter } from "./treeSitterPlugin";
import { generateStaticFallbackPng } from "@/viewers/htmlSandboxUtils";
import {
  ICON_CHEVRON_UP_13,
  ICON_CODE_13,
  ICON_COPY_13,
  ICON_EXTRACT_12,
  ICON_EYE_13,
  ICON_MOON_13,
  ICON_STRUCT_12,
  ICON_SUN_13,
  ICON_SYNC_12,
  ICON_WRAP_13,
  copyWithInlineFeedback,
} from "@/utils/icons";
import type { MediaDarkOverride } from "@/utils/darkMediaAdapt";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { openCodeBlockLangPicker } from "./langPicker";
import { getCachedMermaidSvg, mountMermaidSvgInto, renderMermaidToSvg } from "./mermaidPreview";
import { mountHtmlSandboxPreview, type HtmlSandboxHandle } from "./htmlSandboxPreview";
import { buildPrintSourcePre, renderDriftDrawerInto } from "./driftDrawer";
import { pulseSelectionCopy } from "@/utils/copyFeedback";
import { getLastCtrlPointerCoords } from "./ctrlHoverPeek";
import { scrollElementWithinContainer } from "@/utils/scrollWithin";
import {
  claimInteractionFocus,
  createSurfaceId,
  registerInteractionSurface,
} from "@/editor/interactionBus";

export interface CodeBlockViewContext extends CodeInteractionContext {
  readOnly?: boolean;
  getTheme: () => ThemeMode;
  onSelectInspector: (sel: InspectorSelection) => void;
  onExtractDiagram: (
    pos: number,
    lang: "html" | "svg",
    code: string,
    pngBase64: string | null
  ) => Promise<void>;
  onOpenStructLayout?: (sel: InspectorSelection) => void;
  onAnchorSynced?: (label: string) => void;
}

const activeCodeBlockViews = new Set<CodeBlockNodeView>();
const blocks = new WeakMap<Element, CodeBlockNodeView>();
const proximityObservers = new WeakMap<Element, IntersectionObserver>();
let fallbackProximityObserver: IntersectionObserver | undefined;
const SCROLL_ROOT_SELECTOR = ".emde-document-scroll, .emde-ctx-md-rendered";

function getProximityObserver(scrollRoot: Element | null): IntersectionObserver {
  if (!scrollRoot) {
    return (fallbackProximityObserver ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) blocks.get(entry.target)?.startAnalysis();
        }
      },
      { rootMargin: "800px 0px" }
    ));
  }
  let obs = proximityObservers.get(scrollRoot);
  if (!obs) {
    obs = new IntersectionObserver(
      (entries) => {
        if ((scrollRoot as HTMLElement).clientHeight === 0) return;
        for (const entry of entries) {
          if (entry.isIntersecting) blocks.get(entry.target)?.startAnalysis();
        }
      },
      { root: scrollRoot, rootMargin: "800px 0px" }
    );
    proximityObservers.set(scrollRoot, obs);
  }
  return obs;
}

function onCtrlPress(ev: KeyboardEvent) {
  if (ev.repeat || (ev.key !== "Control" && ev.key !== "Meta")) return;
  const pt = getLastCtrlPointerCoords();
  if (!pt) return;
  const hit = document.elementFromPoint(pt.x, pt.y);
  const block = hit?.closest(".emde-codeblock-wrapper");
  if (hit && block) blocks.get(block)?.hoverAtPointer(hit, pt);
}

export function refreshCodeSemantics() {
  for (const block of activeCodeBlockViews) block.refreshSemantics();
  notifySemanticsRefresh();
}
let latestAnchorChecks: AnchorCheckResult[] = [];

// CodeMirror virtualizes long documents. Materialize text only during printing.
export async function preparePrintSemantics() {
  await Promise.all(
    Array.from(activeCodeBlockViews)
      .filter((b) => !b.isReadOnly)
      .map((block) => block.ensurePrintSemantics())
  );
}

export function preparePrintSources(printing: boolean) {
  for (const view of activeCodeBlockViews) {
    if (!view.isReadOnly) view.setPrintSource(printing);
  }
}

export function broadcastF8Highlights(entries: F8HighlightEntry[]): void {
  for (const nv of activeCodeBlockViews) {
    nv.applyF8Highlights(entries);
  }
}

export function broadcastThemeToCodeBlocks(theme: ThemeMode): void {
  for (const nv of activeCodeBlockViews) {
    nv.refreshTheme(theme);
  }
}

export function broadcastViewModeToCodeBlocks(mode: ViewMode): void {
  for (const nv of activeCodeBlockViews) {
    nv.refreshViewMode(mode);
  }
}

export function broadcastAnchorChecksToCodeBlocks(results: AnchorCheckResult[]): void {
  latestAnchorChecks = results;
  for (const nv of activeCodeBlockViews) {
    if (!nv.isReadOnly) nv.applyAnchorChecks(results);
  }
}

export function syncAllDriftedCodeBlocks(): number {
  let count = 0;
  for (const nv of Array.from(activeCodeBlockViews)) {
    if (!nv.isReadOnly && nv.syncIfDrifted()) count += 1;
  }
  return count;
}

export function toggleDriftDrawerForAnchor(src: string, locatorLabel: string): boolean {
  for (const nv of activeCodeBlockViews) {
    if (!nv.isReadOnly && nv.matchesAnchor(src, locatorLabel)) {
      nv.toggleDriftDrawerPublic();
      return true;
    }
  }
  return false;
}

export function focusDriftDrawerForAnchor(src: string, locatorLabel: string): boolean {
  for (const nv of activeCodeBlockViews) {
    if (!nv.isReadOnly && nv.matchesAnchor(src, locatorLabel)) {
      nv.focusAndOpenDriftDrawerPublic();
      return true;
    }
  }
  return false;
}

export function syncSingleDriftAnchor(src: string, locatorLabel: string): boolean {
  for (const nv of activeCodeBlockViews) {
    if (!nv.isReadOnly && nv.matchesAnchor(src, locatorLabel)) {
      return nv.syncIfDrifted();
    }
  }
  return false;
}

export function clearOtherCodeBlockSelections(except?: CodeBlockNodeView): void {
  for (const nv of activeCodeBlockViews) {
    if (nv !== except) {
      nv.clearSelectionIfInactive();
    }
  }
}

export class CodeBlockNodeView implements NodeView {
  dom: HTMLElement;
  readonly isReadOnly: boolean;
  private node: PMNode;
  private pmView: PMView;
  private getPos: () => number | undefined;
  private ctx: CodeBlockViewContext;

  private bodyEl: HTMLDivElement;
  private driftDrawerEl: HTMLDivElement;
  private cmContainer: HTMLElement;
  private previewContainer: HTMLElement;
  private toolbar: HTMLElement;
  private langBadge: HTMLButtonElement;
  private cspBadge: HTMLSpanElement;
  private driftBtn: HTMLButtonElement;
  private structBtn: HTMLButtonElement;
  private toggleBtn: HTMLButtonElement | null = null;
  private extractBtn: HTMLButtonElement | null = null;
  private darkAdaptBtn: HTMLButtonElement | null = null;
  private escBtn: HTMLButtonElement | null = null;
  private wrapBtn: HTMLButtonElement;
  private collapseBtn: HTMLButtonElement;
  private collapsedBar: HTMLDivElement;
  private copyBtn: HTMLButtonElement;

  private cm: CMView;
  private langCompartment = new Compartment();
  private wrapCompartment = new Compartment();
  private updating = false;
  private showingPreview = false;
  private collapsed = false;
  private wrapped = false;
  private driftState: AnchorCheckResult | null = null;
  private inactiveLines = new Set<number>();
  private driftDrawerOpen = false;
  private driftEscHandler: ((ev: KeyboardEvent) => void) | null = null;
  private interactions: CodeInteractions;
  private started = false;
  private syntaxTimer?: number;
  private syntaxVersion = 0;
  private semanticVersion = 0;
  private analyzedVersion = -1;
  private semanticTimer: number | null = null;
  private mermaidCache: { key: string; svg: string } | null = null;
  private previewRenderSeq = 0;
  private lastSandboxHeight = 140;
  private closeLangPicker: (() => void) | null = null;
  private surfaceId: string;
  private unregisterSurface: (() => void) | null = null;
  private inViewport = typeof IntersectionObserver === "undefined";
  private destroyed = false;
  private proximityObs: IntersectionObserver | null = null;
  private observer: IntersectionObserver | null = null;
  private sandboxHandle: HtmlSandboxHandle | null = null;
  private darkOverride: MediaDarkOverride | undefined;

  constructor(
    node: PMNode,
    view: PMView,
    getPos: () => number | undefined,
    ctx: CodeBlockViewContext
  ) {
    this.node = node;
    this.pmView = view;
    this.getPos = getPos;
    this.ctx = ctx;
    this.isReadOnly = Boolean(ctx.readOnly);

    this.dom = document.createElement("div");
    this.dom.className = "emde-codeblock-wrapper";
    this.dom.setAttribute("data-language", this.lang());
    this.surfaceId = createSurfaceId("codeblock");

    // Restrained L2 header bar (block mousedown so clicking empty bar never leaks into adjacent blocks)
    this.toolbar = document.createElement("div");
    this.toolbar.className = "emde-block-toolbar";
    this.toolbar.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).tagName !== "INPUT") {
        e.preventDefault();
        e.stopPropagation();
      }
      this.notifyInspector();
    });

    this.langBadge = document.createElement("button");
    this.langBadge.type = "button";
    this.langBadge.className = "emde-tb-lang";
    this.langBadge.textContent = this.node.attrs.info || this.lang() || "text";
    this.langBadge.title = "语言";
    if (this.isReadOnly) {
      this.langBadge.style.cursor = "default";
    } else {
      this.langBadge.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.openLangPicker();
      });
    }
    this.toolbar.appendChild(this.langBadge);

    this.cspBadge = document.createElement("span");
    this.cspBadge.className = "emde-tb-csp";
    this.cspBadge.style.display = "none";
    this.toolbar.appendChild(this.cspBadge);

    const actions = document.createElement("div");
    actions.className = "emde-tb-actions";

    this.driftBtn = document.createElement("button");
    this.driftBtn.type = "button";
    this.driftBtn.className = "emde-tb-btn emde-tb-drift";
    this.driftBtn.style.display = "none";
    this.driftBtn.setAttribute("data-testid", "drift-sync-toggle");
    this.driftBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.toggleDriftDrawer();
    });
    actions.appendChild(this.driftBtn);

    this.structBtn = document.createElement("button");
    this.structBtn.type = "button";
    this.structBtn.className = "emde-tb-btn";
    this.structBtn.innerHTML = `${ICON_STRUCT_12}<span>布局</span>`;
    this.structBtn.setAttribute("data-testid", "codeblock-struct-btn");
    this.structBtn.style.display = "none";
    this.structBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const sel = this.buildInspectorSelection();
      if (sel) {
        this.ctx.onSelectInspector(sel);
        this.ctx.onOpenStructLayout?.(sel);
      }
    });
    actions.appendChild(this.structBtn);
    this.refreshStructBtnVisibility();

    if (this.isHtmlOrSvg()) {
      this.escBtn = document.createElement("button");
      this.escBtn.type = "button";
      this.escBtn.className = "emde-tb-btn";
      this.escBtn.textContent = "Esc";
      this.escBtn.style.display = "none";
      this.escBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.sandboxHandle?.deactivate();
      });
      actions.appendChild(this.escBtn);
    }

    if (this.isPreviewable()) {
      this.toggleBtn = document.createElement("button");
      this.toggleBtn.type = "button";
      this.toggleBtn.className = "emde-tb-btn";
      this.toggleBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.setPreviewMode(!this.showingPreview);
      });
      actions.appendChild(this.toggleBtn);
    }

    if (this.isHtmlOrSvg()) {
      if (!this.isReadOnly) {
        this.extractBtn = document.createElement("button");
        this.extractBtn.type = "button";
        this.extractBtn.className = "emde-tb-btn emde-tb-accent";
        this.extractBtn.innerHTML = `${ICON_EXTRACT_12}<span>抽离</span>`;
        this.extractBtn.setAttribute("aria-label", "抽离");
        this.extractBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          void this.triggerExtract();
        });
        actions.appendChild(this.extractBtn);
      }

      this.darkAdaptBtn = document.createElement("button");
      this.darkAdaptBtn.type = "button";
      this.darkAdaptBtn.className = "emde-tb-icon-btn";
      this.darkAdaptBtn.setAttribute("data-testid", "sandbox-dark-adapt-btn");
      this.darkAdaptBtn.style.display = "none";
      this.darkAdaptBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.toggleSandboxDarkAdapt();
      });
      actions.appendChild(this.darkAdaptBtn);
    }

    this.wrapBtn = document.createElement("button");
    this.wrapBtn.type = "button";
    this.wrapBtn.className = "emde-tb-icon-btn emde-wrap-btn";
    this.wrapBtn.setAttribute("data-testid", "codeblock-wrap-btn");
    this.wrapBtn.innerHTML = ICON_WRAP_13;
    this.wrapBtn.title = "折行";
    this.wrapBtn.setAttribute("aria-label", "切换自动折行");
    this.wrapBtn.setAttribute("aria-pressed", "false");
    this.wrapBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.setWrapped(!this.wrapped);
    });
    actions.appendChild(this.wrapBtn);

    this.collapseBtn = document.createElement("button");
    this.collapseBtn.type = "button";
    this.collapseBtn.className = "emde-tb-icon-btn emde-collapse-btn";
    this.collapseBtn.innerHTML = ICON_CHEVRON_UP_13;
    this.collapseBtn.title = "折叠";
    this.collapseBtn.setAttribute("aria-label", "折叠代码块");
    this.collapseBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.setCollapsed(!this.collapsed);
    });
    actions.appendChild(this.collapseBtn);

    this.copyBtn = document.createElement("button");
    this.copyBtn.type = "button";
    this.copyBtn.className = "emde-tb-icon-btn";
    this.copyBtn.innerHTML = ICON_COPY_13;
    this.copyBtn.title = "复制";
    this.copyBtn.setAttribute("aria-label", "复制");
    this.copyBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      copyWithInlineFeedback(this.node.textContent, this.copyBtn, this.copyBtn, 13);
    });
    actions.appendChild(this.copyBtn);

    this.toolbar.appendChild(actions);
    this.dom.appendChild(this.toolbar);

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "emde-codeblock-body";

    this.driftDrawerEl = document.createElement("div");
    this.driftDrawerEl.className = "emde-drift-drawer";
    this.driftDrawerEl.setAttribute("data-testid", "drift-diff-drawer");
    this.driftDrawerEl.style.display = "none";
    this.bodyEl.appendChild(this.driftDrawerEl);

    this.cmContainer = document.createElement("div");
    this.cmContainer.className = "emde-cm-host";
    this.bodyEl.appendChild(this.cmContainer);

    this.previewContainer = document.createElement("div");
    this.previewContainer.className = "emde-preview-host";
    this.previewContainer.style.display = "none";
    this.bodyEl.appendChild(this.previewContainer);

    this.collapsedBar = document.createElement("div");
    this.collapsedBar.className = "emde-code-collapsed-bar";
    this.collapsedBar.style.display = "none";
    this.collapsedBar.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setCollapsed(false);
    });
    this.bodyEl.appendChild(this.collapsedBar);
    this.dom.appendChild(this.bodyEl);

    this.dom.addEventListener("mousedown", () => {
      claimInteractionFocus(this.surfaceId);
      clearOtherCodeBlockSelections(this);
      this.notifyInspector();
    });

    this.interactions = new CodeInteractions(ctx, this.surfaceId, {
      readOnly: this.isReadOnly,
      language: () => this.lang(),
      preview: () => this.showingPreview,
      anchor: () => {
        const anchor = this.getPairedAnchorComment();
        if (!anchor) return null;
        return {
          src: anchor.src,
          startLine: this.driftState?.liveStartLine ?? (Number(anchor.locatorLabel.match(/^L(\d+)/)?.[1]) || undefined),
        };
      },
      menu: () => ({
        collapsed: this.collapsed,
        isPreviewable: this.isPreviewable(),
        isHtmlOrSvg: this.isHtmlOrSvg(),
        onCopyAll: () => {
          copyWithInlineFeedback(this.node.textContent, this.copyBtn, this.copyBtn, 13);
        },
        wrapped: this.wrapped,
        onToggleWrap: () => this.setWrapped(!this.wrapped),
        onToggleCollapse: () => this.setCollapsed(!this.collapsed),
        onTogglePreview: () => this.setPreviewMode(!this.showingPreview),
        onExtractDiagram: this.isReadOnly ? undefined : () => void this.triggerExtract(),
        darkAdaptLabel:
          this.sandboxHandle?.darkAdapt === "invert" ? "显示原色" : "暗色适配",
        onToggleDarkAdapt:
          this.isHtmlOrSvg() &&
          this.showingPreview &&
          this.ctx.getTheme() === "dark" &&
          Boolean(this.sandboxHandle?.autoDarkCandidate || this.darkOverride !== undefined)
            ? () => this.toggleSandboxDarkAdapt()
            : undefined,
        hasDrift: !this.isReadOnly && this.driftState?.status === "drifted",
        onToggleDriftDiff: this.isReadOnly ? undefined : () => this.toggleDriftDrawer(),
      }),
    });
    this.dom.addEventListener("contextmenu", e => this.interactions.openMenu(e));

    const startState = EditorState.create({
      doc: this.node.textContent,
      extensions: [
        ...(this.isReadOnly
          ? [EditorState.readOnly.of(true), CMView.editable.of(false)]
          : []),
        EditorState.tabSize.of(4),
        indentUnit.of("    "),
        lineNumbers(),
        drawSelection({ drawRangeCursor: false }),
        ...(this.isReadOnly ? [] : [highlightActiveLine()]),
        CMView.updateListener.of((u) => {
          if (u.selectionSet) {
            u.view.dom.classList.toggle("cm-has-selection", !u.state.selection.main.empty);
          }
        }),
        this.langCompartment.of(buildCodeSurfaceLanguageExtension(this.lang())),
        this.wrapCompartment.of([]),
        this.interactions.extensions(),
        createInactiveRegionsExtension(),
        createF8HighlightExtension(this.ctx.getF8Highlights(), this.ctx.onToggleF8Term),
        cmKeymap.of([
          ...this.boundaryKeymap(),
          {
            key: "Mod-z",
            run: () => pmUndo(this.pmView.state, this.pmView.dispatch),
          },
          {
            key: "Mod-y",
            run: () => pmRedo(this.pmView.state, this.pmView.dispatch),
          },
          {
            key: "Shift-Mod-z",
            run: () => pmRedo(this.pmView.state, this.pmView.dispatch),
          },
          indentWithTab,
          ...defaultKeymap,
        ]),
        CMView.updateListener.of((update) => this.forwardUpdate(update)),
        CMView.domEventHandlers({
          keydown: (ev, view) => {
            if (
              document.documentElement.getAttribute("data-caret-mode") === "overtype" &&
              !ev.isComposing &&
              !ev.ctrlKey &&
              !ev.metaKey &&
              !ev.altKey &&
              ev.key.length === 1
            ) {
              const sel = view.state.selection.main;
              if (sel.empty && sel.head < view.state.doc.length) {
                const line = view.state.doc.lineAt(sel.head);
                if (sel.head < line.to) {
                  ev.preventDefault();
                  view.dispatch({
                    changes: { from: sel.head, to: sel.head + 1, insert: ev.key },
                    selection: { anchor: sel.head + ev.key.length },
                  });
                  return true;
                }
              }
            }
            return false;
          },
          focus: () => {
            claimInteractionFocus(this.surfaceId);
            this.notifyInspector();
            return false;
          },
          copy: () => {
            if (!this.cm.state.selection.main.empty) {
              pulseSelectionCopy(this.cm.dom.querySelector(".cm-selectionLayer"));
            }
            return false;
          },
        }),
      ],
    });

    this.cm = new CMView({
      state: startState,
      parent: this.cmContainer,
    });

    this.cm.scrollDOM.addEventListener(
      "wheel",
      (ev: WheelEvent) => {
        if (!this.wrapped && ev.shiftKey && Math.abs(ev.deltaY) > 0) {
          this.cm.scrollDOM.scrollLeft += ev.deltaY;
          ev.preventDefault();
        }
      },
      { passive: false }
    );

    blocks.set(this.dom, this);
    if (!activeCodeBlockViews.size) window.addEventListener("keydown", onCtrlPress);
    this.interactions.attach(this.cm);

    this.unregisterSurface = registerInteractionSurface(this.surfaceId, () => {
      this.clearSelectionForce();
    });

    if (typeof IntersectionObserver === "undefined") {
      this.startAnalysis();
    } else {
      // One observer per scroll container (main document OR sidebar read-only Markdown preview).
      const scrollRoot = this.pmView.dom.closest(SCROLL_ROOT_SELECTOR);
      const obs = getProximityObserver(scrollRoot);
      this.proximityObs = obs;
      obs.observe(this.dom);
    }

    const autoPreview =
      (this.isHtmlOrSvg() && Boolean(this.node.attrs.live)) || this.lang() === "mermaid";
    this.setupIntersectionObserver();
    this.setPreviewMode(autoPreview, false);

    activeCodeBlockViews.add(this);
    if (!this.isReadOnly && latestAnchorChecks.length > 0) {
      requestAnimationFrame(() => this.applyAnchorChecks(latestAnchorChecks));
    }
  }

  hoverAtPointer(hit: Element, pt: { x: number; y: number }) {
    if (!this.showingPreview && !this.collapsed && this.cm.contentDOM.contains(hit)) {
      this.interactions.updateCtrlHoverAt(pt.x, pt.y);
    }
  }

  public startAnalysis() {
    if (this.started) return;
    this.started = true;
    this.proximityObs?.unobserve(this.dom);
    this.proximityObs = null;
    this.scheduleSyntax(true);
    this.scheduleSemanticsRefresh();
  }

  private scheduleSyntax(immediate: boolean) {
    const version = ++this.syntaxVersion;
    window.clearTimeout(this.syntaxTimer);
    if (!isTauriRuntime() && !isCLikeLang(this.lang())) return;
    const run = () => {
      const paired = this.getPairedAnchorComment();
      const anchor = paired?.src ? { anchorSrc: paired.src } : undefined;
      void syncTreeSitter(this.cm, this.lang(), () => version === this.syntaxVersion, anchor);
    };
    if (immediate) run();
    else this.syntaxTimer = window.setTimeout(run, isTauriRuntime() ? 90 : 40);
  }

  refreshSemantics() {
    if (this.started) this.scheduleSemanticsRefresh();
    else ++this.semanticVersion;
  }

  private lang(): string {
    return String(this.node.attrs.language || "").toLowerCase();
  }

  private isCStyleLang(): boolean {
    const l = this.lang();
    return l === "c" || l === "cpp" || l === "c++" || l === "h" || l === "hpp" || ["cc", "cxx", "hh", "hxx"].includes(l);
  }

  private isHtmlOrSvg(): boolean {
    const l = this.lang();
    return l === "html" || l === "svg";
  }

  private isPreviewable(): boolean {
    return this.isHtmlOrSvg() || this.lang() === "mermaid";
  }

  private refreshStructBtnVisibility() {
    const show =
      this.isCStyleLang() &&
      this.ctx.getViewMode() !== "write" &&
      /\bstruct\b/.test(this.node.textContent);
    this.structBtn.style.display = show ? "inline-flex" : "none";
  }

  private buildInspectorSelection(): InspectorSelection | null {
    const pos = this.getPos();
    if (pos === undefined) return null;
    const code = this.node.textContent;
    const lineCount = code.split(/\r?\n/).length;

    let sourceAnchor: string | undefined;
    try {
      const $pos = this.pmView.state.doc.resolve(pos);
      const idx = $pos.index(0);
      if (idx > 0) {
        const prev = this.pmView.state.doc.child(idx - 1);
        if (prev.type.name === "html_comment" && /emde:src=/.test(String(prev.attrs.content))) {
          sourceAnchor = String(prev.attrs.content);
        }
      }
    } catch {
      // ignore
    }

    return {
      kind: "code",
      pos,
      language: this.lang() || "text",
      info: String(this.node.attrs.info || ""),
      lineCount,
      code,
      sourceAnchor,
    };
  }

  private notifyInspector() {
    const sel = this.buildInspectorSelection();
    if (sel) {
      this.ctx.onSelectInspector(sel);
    }
  }

  private refreshWrapBtnVisibility() {
    this.wrapBtn.style.display = this.showingPreview || this.collapsed ? "none" : "";
  }

  private setWrapped(next: boolean) {
    if (this.wrapped === next) return;
    const fromHeight =
      !this.collapsed && !this.showingPreview
        ? this.bodyEl.getBoundingClientRect().height
        : 0;
    this.wrapped = next;
    this.dom.classList.toggle("is-wrapped", next);
    this.wrapBtn.classList.toggle("active", next);
    this.wrapBtn.setAttribute("aria-pressed", next ? "true" : "false");
    this.cm.dispatch({
      effects: this.wrapCompartment.reconfigure(next ? CMView.lineWrapping : []),
    });
    if (fromHeight > 0) {
      animateHeightTransition(this.bodyEl, fromHeight);
    }
  }

  private setCollapsed(next: boolean) {
    if (this.collapsed === next) return;
    const fromHeight = this.bodyEl.getBoundingClientRect().height;
    this.collapsed = next;
    this.dom.classList.toggle("is-collapsed", next);
    this.refreshWrapBtnVisibility();
    const lineCount = this.node.textContent.split(/\r?\n/).length;
    this.collapseBtn.title = next ? "展开" : "折叠";
    this.collapseBtn.setAttribute("aria-label", next ? "展开代码块" : "折叠代码块");
    if (next) {
      this.cmContainer.style.display = "none";
      this.previewContainer.style.display = "none";
      this.collapsedBar.textContent = `已折叠 · ${lineCount} 行`;
      this.collapsedBar.style.display = "flex";
      replayViewFadeIn(this.collapsedBar);
    } else {
      this.collapsedBar.style.display = "none";
      if (this.showingPreview) {
        this.cmContainer.style.display = "none";
        this.previewContainer.style.display = "block";
        if (this.previewContainer.childElementCount === 0) {
          this.renderPreview(false);
        }
        replayViewFadeIn(this.previewContainer);
      } else {
        this.previewContainer.style.display = "none";
        this.cmContainer.style.display = "block";
        replayViewFadeIn(this.cmContainer);
      }
    }
    animateHeightTransition(this.bodyEl, fromHeight);
  }

  private openLangPicker() {
    if (this.closeLangPicker) {
      this.closeLangPicker();
      return;
    }
    const currentInfo = String(this.node.attrs.info || this.lang() || "text").trim();
    this.closeLangPicker = openCodeBlockLangPicker({
      anchorEl: this.langBadge,
      currentInfo,
      onClosed: () => {
        this.closeLangPicker = null;
      },
      onSelect: (nextInfoRaw) => {
        const nextInfo = nextInfoRaw.trim() || "text";
        const nextLang = (nextInfo.split(/\s+/)[0] || "").toLowerCase();
        const nextLive = /\blive\b/.test(nextInfo);
        const pos = this.getPos();
        if (pos !== undefined) {
          const tr = this.pmView.state.tr.setNodeMarkup(pos, undefined, {
            ...this.node.attrs,
            info: nextInfo,
            language: nextLang,
            live: nextLive,
          });
          this.pmView.dispatch(closeHistory(tr));
        }
      },
    });
  }

  private async triggerExtract() {
    const pos = this.getPos();
    if (pos === undefined || !this.isHtmlOrSvg()) return;
    const lang = this.lang() as "html" | "svg";
    const code = this.node.textContent;
    const pngBase64 = await generateStaticFallbackPng(code, lang, lang.toUpperCase());
    await this.ctx.onExtractDiagram(pos, lang, code, pngBase64);
  }

  private setupIntersectionObserver() {
    if (!this.isPreviewable() || typeof IntersectionObserver === "undefined") return;
    const attach = () => {
      if (this.destroyed || !this.dom.isConnected || this.observer) return;
      const scrollRoot = this.dom.closest(SCROLL_ROOT_SELECTOR) as HTMLElement | null;
      const margin = this.isReadOnly ? "320px 0px 320px 0px" : "900px 0px 900px 0px";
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
            if (this.showingPreview && !this.collapsed) {
              this.renderPreview(false);
            }
          }
        },
        { root: scrollRoot, rootMargin: margin }
      );
      this.observer.observe(this.dom);
    };
    queueMicrotask(() => {
      if (this.destroyed) return;
      if (this.dom.isConnected) attach();
      else requestAnimationFrame(attach);
    });
  }

  private setPreviewMode(show: boolean, animate = true) {
    const nextPreview = show && this.isPreviewable();
    const fromHeight = animate ? this.bodyEl.getBoundingClientRect().height : 0;
    this.showingPreview = nextPreview;
    if (this.escBtn) this.escBtn.style.display = "none";
    this.cspBadge.style.display = "none";

    // Switching preview/source while collapsed automatically unfolds smoothly
    if (this.collapsed) {
      this.collapsed = false;
      this.dom.classList.remove("is-collapsed");
      this.collapseBtn.title = "折叠";
      this.collapseBtn.setAttribute("aria-label", "折叠代码块");
      this.collapsedBar.style.display = "none";
    }

    if (this.toggleBtn) {
      this.toggleBtn.innerHTML = this.showingPreview
        ? `${ICON_CODE_13}<span>源码</span>`
        : `${ICON_EYE_13}<span>预览</span>`;
      this.toggleBtn.title = this.showingPreview ? "查看源码" : "返回预览";
      this.toggleBtn.setAttribute("aria-label", this.showingPreview ? "源码" : "预览");
    }
    this.refreshWrapBtnVisibility();

    if (this.showingPreview) {
      if (this.lang() === "mermaid") {
        // Zero-flicker Mermaid handoff: uses synchronous SVG cache when unchanged,
        // or pre-renders off-screen BEFORE hiding CodeMirror when edited!
        const cachedSvg = getCachedMermaidSvg(this.node.textContent, this.ctx.getTheme());
        if (this.inViewport || cachedSvg !== undefined) {
          this.renderMermaidPreview(animate, fromHeight);
        } else {
          this.cmContainer.style.display = "none";
          this.previewContainer.style.display = "block";
          this.renderPreview(animate);
        }
        return;
      }
      this.cmContainer.style.display = "none";
      this.previewContainer.style.display = "block";
      this.renderPreview(animate);
      if (animate) {
        animateHeightTransition(this.bodyEl, fromHeight);
        replayViewFadeIn(this.previewContainer);
      }
    } else {
      this.previewRenderSeq += 1;
      this.cleanupSandboxListeners();
      this.refreshDarkAdaptBtn();
      this.previewContainer.innerHTML = "";
      this.previewContainer.style.display = "none";
      this.cmContainer.style.display = "block";
      if (animate) {
        animateHeightTransition(this.bodyEl, fromHeight);
        replayViewFadeIn(this.cmContainer);
      }
    }
  }

  private cleanupSandboxListeners() {
    this.sandboxHandle?.destroy();
    this.sandboxHandle = null;
  }

  private toggleSandboxDarkAdapt() {
    if (!this.isHtmlOrSvg() || !this.showingPreview) return;
    const isInverted = this.sandboxHandle?.darkAdapt === "invert";
    this.darkOverride = isInverted ? "original" : "invert";
    this.renderPreview(false);
  }

  private refreshDarkAdaptBtn() {
    if (!this.darkAdaptBtn) return;
    const handle = this.sandboxHandle;
    const show =
      this.isHtmlOrSvg() &&
      this.showingPreview &&
      this.ctx.getTheme() === "dark" &&
      Boolean(handle && (handle.autoDarkCandidate || this.darkOverride !== undefined));
    if (!show || !handle) {
      this.darkAdaptBtn.style.display = "none";
      return;
    }
    const isInverted = handle.darkAdapt === "invert";
    this.darkAdaptBtn.style.display = "inline-flex";
    this.darkAdaptBtn.innerHTML = isInverted ? ICON_SUN_13 : ICON_MOON_13;
    this.darkAdaptBtn.title = isInverted ? "显示原色" : "暗色适配";
    this.darkAdaptBtn.setAttribute("aria-label", isInverted ? "显示原色" : "暗色适配");
  }

  private renderPreview(animate = false) {
    this.cleanupSandboxListeners();

    // Off-screen skeleton without noisy technical copy (avoids eager WebView2 OOPIF creation off-screen)
    if (!this.inViewport) {
      this.refreshDarkAdaptBtn();
      this.previewContainer.innerHTML = "";
      const skeleton = document.createElement("div");
      skeleton.className = "emde-lazy-skeleton";
      skeleton.style.height = `${this.lastSandboxHeight}px`;
      this.previewContainer.appendChild(skeleton);
      return;
    }

    if (this.lang() === "mermaid") {
      this.refreshDarkAdaptBtn();
      this.renderMermaidPreview(animate, this.bodyEl.getBoundingClientRect().height);
      return;
    }

    this.previewContainer.innerHTML = "";
    if (this.isHtmlOrSvg()) {
      this.sandboxHandle = mountHtmlSandboxPreview({
        code: this.node.textContent,
        lang: this.lang() as "html" | "svg",
        theme: this.ctx.getTheme(),
        darkOverride: this.darkOverride,
        previewContainer: this.previewContainer,
        cspBadge: this.cspBadge,
        escBtn: this.escBtn,
        initialHeight: this.lastSandboxHeight,
        onHeightChange: (h) => {
          this.lastSandboxHeight = h;
        },
        onNotifyInspector: () => this.notifyInspector(),
        onDoubleClickToSource: () => {
          this.setPreviewMode(false);
          this.cm.focus();
        },
      });
    }
    this.refreshDarkAdaptBtn();
  }

  private mountMermaidSvg(svgHtml: string, isError: boolean, animate: boolean, fromHeight: number) {
    mountMermaidSvgInto({
      previewContainer: this.previewContainer,
      cmContainer: this.cmContainer,
      bodyEl: this.bodyEl,
      svgHtml,
      isError,
      animate,
      fromHeight,
      onDoubleClickToSource: () => {
        this.setPreviewMode(false);
        this.cm.focus();
      },
    });
  }

  private renderMermaidPreview(animate = false, fromHeight = 0) {
    const seq = ++this.previewRenderSeq;
    const theme = this.ctx.getTheme();
    const code = this.node.textContent;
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
      this.cmContainer.style.display = "none";
      this.previewContainer.style.display = "block";
    }

    void (async () => {
      try {
        const svg = await renderMermaidToSvg(code, theme);
        if (seq !== this.previewRenderSeq || !this.showingPreview || this.collapsed || !this.dom.isConnected) {
          return;
        }
        this.mermaidCache = { key: cacheKey, svg };
        const liveFromHeight = animate ? this.bodyEl.getBoundingClientRect().height : 0;
        this.mountMermaidSvg(svg, false, animate, liveFromHeight);
      } catch (err) {
        if (seq !== this.previewRenderSeq || !this.showingPreview || this.collapsed || !this.dom.isConnected) {
          return;
        }
        const liveFromHeight = animate ? this.bodyEl.getBoundingClientRect().height : 0;
        this.mountMermaidSvg(String(err), true, animate, liveFromHeight);
      }
    })();
  }

  public applyF8Highlights(entries: F8HighlightEntry[]) {
    this.cm.dispatch({ effects: setF8HighlightsEffect.of(entries) });
  }

  public refreshTheme(_theme: ThemeMode) {
    this.mermaidCache = null;
    if (this.showingPreview && !this.collapsed) {
      this.renderPreview(false);
    } else {
      this.refreshDarkAdaptBtn();
    }
  }

  private boundaryKeymap() {
    const maybeEscape = (unit: "line" | "char", dir: -1 | 1) => {
      return (view: CMView): boolean => {
        const sel = view.state.selection.main;
        if (!sel.empty) return false;

        if (unit === "line") {
          const line = view.state.doc.lineAt(sel.head);
          if (dir < 0 && line.number > 1) return false;
          if (dir > 0 && line.number < view.state.doc.lines) return false;
        } else {
          if (dir < 0 && sel.head > 0) return false;
          if (dir > 0 && sel.head < view.state.doc.length) return false;
        }

        const pos = this.getPos();
        if (pos === undefined) return false;
        const targetPos = dir < 0 ? pos : pos + this.node.nodeSize;
        const selection = Selection.near(this.pmView.state.doc.resolve(targetPos), dir);
        const tr = this.pmView.state.tr.setSelection(selection).scrollIntoView();
        this.pmView.dispatch(tr);
        this.pmView.focus();
        return true;
      };
    };

    return [
      { key: "ArrowUp", run: maybeEscape("line", -1) },
      { key: "ArrowDown", run: maybeEscape("line", 1) },
      { key: "ArrowLeft", run: maybeEscape("char", -1) },
      { key: "ArrowRight", run: maybeEscape("char", 1) },
      {
        key: "Mod-Enter",
        run: () => {
          if (exitCode(this.pmView.state, this.pmView.dispatch)) {
            this.pmView.focus();
            return true;
          }
          return false;
        },
      },
    ];
  }

  private forwardUpdate(update: { docChanged: boolean; state: EditorState; view: CMView }) {
    if (this.isReadOnly || this.updating || !update.docChanged) return;
    const pos = this.getPos();
    if (pos === undefined) return;
    const offset = pos + 1;

    const newText = update.state.doc.toString();
    const oldText = this.node.textContent;
    if (newText !== oldText) {
      this.updating = true;
      try {
        const tr = this.pmView.state.tr;
        const start = offset;
        const end = offset + oldText.length;
        if (newText.length > 0) {
          tr.replaceWith(start, end, this.pmView.state.schema.text(newText));
        } else {
          tr.delete(start, end);
        }
        this.pmView.dispatch(tr);
      } finally {
        this.updating = false;
      }
    }
  }

  setSelection(anchor: number, head: number) {
    // Never auto-explode a live HTML/SVG/Mermaid preview into raw source on stray selection sync
    if (this.showingPreview) {
      return;
    }
    this.cm.focus();
    this.updating = true;
    try {
      this.cm.dispatch({ selection: { anchor, head } });
    } finally {
      this.updating = false;
    }
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const prevLang = this.lang();
    const prevText = this.node.textContent;
    this.node = node;

    if (this.lang() !== prevLang) this.dom.setAttribute("data-language", this.lang());
    const label = node.attrs.info || this.lang() || "text";
    if (this.langBadge.textContent !== label) this.langBadge.textContent = label;

    if (this.lang() !== prevLang) {
      this.cm.dispatch({
        effects: this.langCompartment.reconfigure(buildCodeSurfaceLanguageExtension(this.lang())),
      });
    }

    const newText = node.textContent;
    if (!this.updating && newText !== this.cm.state.doc.toString()) {
      this.updating = true;
      try {
        this.cm.dispatch({
          changes: { from: 0, to: this.cm.state.doc.length, insert: newText },
        });
      } finally {
        this.updating = false;
      }
    }

    if (newText !== prevText || this.lang() !== prevLang) {
      this.mermaidCache = null;
      this.refreshStructBtnVisibility();
      if (this.showingPreview && !this.collapsed) {
        this.renderPreview(false);
      }
      if (!this.started) this.startAnalysis();
      else {
        this.scheduleSyntax(this.lang() !== prevLang);
        this.scheduleSemanticsRefresh();
      }
    }

    return true;
  }

  private scheduleSemanticsRefresh() {
    const version = ++this.semanticVersion;
    if (this.semanticTimer !== null) {
      window.clearTimeout(this.semanticTimer);
      this.semanticTimer = null;
    }
    if (!this.isCStyleLang() || this.ctx.getViewMode() === "write" || !this.node.textContent.includes("#if")) {
      if (!this.inactiveLines.size) return;
      this.inactiveLines.clear();
      this.cm.dispatch({ effects: setInactiveRegionsEffect.of([]) });
      return;
    }
    this.semanticTimer = window.setTimeout(() => {
      this.semanticTimer = null;
      void this.analyzeRegions(version);
    }, 80);
  }

  async ensurePrintSemantics() {
    if (!this.isCStyleLang() || this.ctx.getViewMode() === "write" ||
        !this.node.textContent.includes("#if") || this.analyzedVersion === this.semanticVersion) return;
    if (this.semanticTimer !== null) window.clearTimeout(this.semanticTimer);
    this.semanticTimer = null;
    await this.analyzeRegions(this.semanticVersion);
  }

  private async analyzeRegions(version: number) {
    if (!this.dom.isConnected) return;
    const current = () =>
      version === this.semanticVersion &&
      this.dom.isConnected &&
      this.ctx.getViewMode() !== "write";
    const ok = await syncCodeSemantics(this.cm, current, {
      language: this.lang(),
      allowClangd: this.ctx.getViewMode() !== "write",
      showInactive: this.ctx.getViewMode() !== "write",
      includeSyntax: false,
      inactiveLinesOut: this.inactiveLines,
    });
    if (ok && current()) {
      this.analyzedVersion = version;
    }
  }

  public refreshViewMode(_mode: ViewMode) {
    this.refreshStructBtnVisibility();
    this.refreshSemantics();
  }

  private getPairedAnchorComment(): {
    commentPos: number;
    commentNode: PMNode;
    src: string;
    locatorLabel: string;
  } | null {
    const pos = this.getPos();
    if (pos === undefined) return null;
    try {
      const $pos = this.pmView.state.doc.resolve(pos);
      const idx = $pos.index(0);
      if (idx <= 0) return null;
      const prev = this.pmView.state.doc.child(idx - 1);
      if (prev.type.name !== "html_comment") return null;
      const raw = String(prev.attrs.content || "");
      const srcM = raw.match(/emde:src="([^"]+)"/);
      if (!srcM) return null;
      const symM = raw.match(/symbol="([^"]+)"/);
      const regM = raw.match(/region="([^"]+)"/);
      const linesM = raw.match(/lines="([^"]+)"/);
      const locatorLabel = symM?.[1]
        ? symM[1]
        : regM?.[1]
        ? `#${regM[1]}`
        : linesM?.[1]
        ? `L${linesM[1]}`
        : "";
      if (!locatorLabel) return null;
      return {
        commentPos: pos - prev.nodeSize,
        commentNode: prev,
        src: srcM[1],
        locatorLabel,
      };
    } catch {
      return null;
    }
  }

  setPrintSource(printing: boolean) {
    this.dom.querySelector(".emde-print-source")?.remove();
    if (!printing || (this.showingPreview && !this.collapsed)) return;
    const pre = buildPrintSourcePre(
      this.cm.state.doc.toString(),
      this.lang() || "text",
      this.isCStyleLang(),
      this.inactiveLines
    );
    this.dom.appendChild(pre);
  }

  public applyAnchorChecks(results: AnchorCheckResult[]) {
    const paired = this.getPairedAnchorComment();
    if (!paired) {
      this.driftState = null;
      this.driftBtn.style.display = "none";
      this.dom.classList.remove("is-drifted");
      if (this.driftDrawerOpen) this.setDriftDrawerOpen(false);
      return;
    }
    const hit =
      results.find(
        (r) => r.src === paired.src && r.locatorLabel === paired.locatorLabel
      ) ?? null;
    this.driftState = hit;
    if (hit && hit.status === "drifted") {
      const stats = hit.diff ? ` +${hit.diff.added}/-${hit.diff.removed}` : "";
      this.driftBtn.innerHTML = `${ICON_SYNC_12}<span>对比 / 同步${stats}</span>`;
      this.driftBtn.title = `${hit.src} › ${hit.locatorLabel}`;
      this.driftBtn.style.display = "inline-flex";
      this.dom.classList.add("is-drifted");
      if (this.driftDrawerOpen) this.renderDriftDrawer();
    } else {
      this.driftBtn.style.display = "none";
      this.dom.classList.remove("is-drifted");
      if (this.driftDrawerOpen) this.setDriftDrawerOpen(false);
    }
  }

  public matchesAnchor(src: string, locatorLabel: string): boolean {
    const paired = this.getPairedAnchorComment();
    return Boolean(
      paired &&
        paired.src === src &&
        paired.locatorLabel === locatorLabel &&
        this.driftState?.status === "drifted"
    );
  }

  public toggleDriftDrawerPublic(): void {
    this.toggleDriftDrawer();
  }

  public focusAndOpenDriftDrawerPublic(): void {
    if (!this.driftState || this.driftState.status !== "drifted") return;
    if (!this.driftDrawerOpen) {
      this.setDriftDrawerOpen(true);
    }
    const scroller = this.dom.closest(SCROLL_ROOT_SELECTOR) as HTMLElement | null;
    scrollElementWithinContainer(this.dom, scroller, { block: "center", behavior: "smooth" });
  }

  private toggleDriftDrawer() {
    if (!this.driftState || this.driftState.status !== "drifted") return;
    this.setDriftDrawerOpen(!this.driftDrawerOpen);
  }

  private cleanupDriftEscHandler() {
    if (this.driftEscHandler) {
      window.removeEventListener("keydown", this.driftEscHandler);
      this.driftEscHandler = null;
    }
  }

  private setDriftDrawerOpen(open: boolean) {
    if (this.driftDrawerOpen === open) return;
    const fromHeight = this.bodyEl.getBoundingClientRect().height;
    this.driftDrawerOpen = open;
    this.cleanupDriftEscHandler();
    if (open) {
      if (this.collapsed) {
        this.collapsed = false;
        this.dom.classList.remove("is-collapsed");
        this.collapsedBar.style.display = "none";
        this.cmContainer.style.display = "block";
      }
      this.renderDriftDrawer();
      this.driftDrawerEl.style.display = "block";
      replayViewFadeIn(this.driftDrawerEl);
      this.driftEscHandler = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && this.driftDrawerOpen) {
          ev.preventDefault();
          this.setDriftDrawerOpen(false);
        }
      };
      window.addEventListener("keydown", this.driftEscHandler);
    } else {
      this.driftDrawerEl.style.display = "none";
      this.driftDrawerEl.innerHTML = "";
    }
    animateHeightTransition(this.bodyEl, fromHeight);
  }

  private renderDriftDrawer() {
    this.driftDrawerEl.innerHTML = "";
    const st = this.driftState;
    if (!st || st.status !== "drifted") return;
    renderDriftDrawerInto(
      this.driftDrawerEl,
      st,
      this.lang() || "c",
      () => {
        this.syncIfDrifted();
      },
      () => this.setDriftDrawerOpen(false)
    );
  }

  /** Atomically replaces BOTH code_block text and paired html_comment hash in ONE Ctrl+Z transaction. */
  public syncIfDrifted(): boolean {
    const st = this.driftState;
    if (!st || st.status !== "drifted" || st.liveCode === null) return false;
    const pos = this.getPos();
    const paired = this.getPairedAnchorComment();
    if (pos === undefined) return false;

    const tr = this.pmView.state.tr;
    // Update code block body first (higher position, so lower comment pos doesn't shift!)
    const start = pos + 1;
    const end = start + this.node.textContent.length;
    if (st.liveCode.length > 0) {
      tr.replaceWith(start, end, this.pmView.state.schema.text(st.liveCode));
    } else {
      tr.delete(start, end);
    }

    if (paired && st.updatedComment) {
      tr.setNodeMarkup(paired.commentPos, undefined, {
        ...paired.commentNode.attrs,
        content: st.updatedComment,
      });
    }

    this.pmView.dispatch(closeHistory(tr));
    this.setDriftDrawerOpen(false);
    this.ctx.onAnchorSynced?.(`${st.src} › ${st.locatorLabel}`);
    return true;
  }

  selectNode() {
    this.dom.classList.add("ProseMirror-selectednode");
    this.notifyInspector();
  }

  deselectNode() {
    this.dom.classList.remove("ProseMirror-selectednode");
  }

  clearSelectionIfInactive(): void {
    if (!this.cm || this.cm.hasFocus) return;
    this.clearSelectionForce();
  }

  private clearSelectionForce(): void {
    if (!this.cm) return;
    const sel = this.cm.state.selection.main;
    if (!sel.empty) {
      this.cm.dispatch({ selection: { anchor: sel.head } });
    }
  }

  stopEvent(event: Event): boolean {
    return this.dom.contains(event.target as Node);
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy() {
    this.destroyed = true;
    this.interactions.destroy();
    if (this.semanticTimer !== null) {
      window.clearTimeout(this.semanticTimer);
      this.semanticTimer = null;
    }
    this.closeLangPicker?.();
    this.cleanupDriftEscHandler();
    window.clearTimeout(this.syntaxTimer);
    ++this.syntaxVersion;
    ++this.semanticVersion;
    this.proximityObs?.unobserve(this.dom);
    this.proximityObs = null;
    blocks.delete(this.dom);
    this.unregisterSurface?.();
    activeCodeBlockViews.delete(this);
    if (!activeCodeBlockViews.size) {
      window.removeEventListener("keydown", onCtrlPress);
      fallbackProximityObserver?.disconnect();
      fallbackProximityObserver = undefined;
    }
    this.cleanupSandboxListeners();
    this.observer?.disconnect();
    this.cm.destroy();
  }
}

export function enterCodeBlockFromProse(pmView: PMView, dir: -1 | 1): boolean {
  const { $head, empty } = pmView.state.selection;
  if (!empty) return false;
  const pos = dir > 0 ? $head.after() : $head.before();
  if (pos < 0 || pos > pmView.state.doc.content.size) return false;
  const target = dir > 0 ? pmView.state.doc.nodeAt(pos) : pmView.state.doc.resolve(pos).nodeBefore;
  if (target && target.type.name === "code_block") {
    const inside = dir > 0 ? pos + 1 : pos - 1;
    pmView.dispatch(pmView.state.tr.setSelection(TextSelection.create(pmView.state.doc, inside)));
    return true;
  }
  return false;
}
