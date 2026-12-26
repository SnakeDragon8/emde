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
import { createAsciiDiagramExtension } from "./asciiDiagramPlugin";
import {
  createCodeBlockFocusExtension,
  createCodeBlockSearchExtension,
  setCodeBlockFocusEffect,
  setCodeBlockSearchEffect,
} from "./codeBlockFocus";
import { createCloseBracketsExtension } from "./closeBrackets";
import {
  createF8HighlightExtension,
  setF8HighlightsEffect,
} from "./f8Highlight";
import {
  createInactiveRegionsExtension,
  setInactiveRegionsEffect,
} from "./inactiveRegions";
import { syncCodeSemantics } from "./codeSemantics";
import { buildCodeSurfaceLanguageExtension, isCLikeLang, syncTreeSitter } from "./treeSitterPlugin";
import { collectCLikePeerCode } from "./peerCode";
import {
  ICON_CHEVRON_UP_13,
  ICON_COPY_13,
  ICON_EXPAND_13,
  ICON_EXTRACT_12,
  ICON_FIT_13,
  ICON_STRUCT_12,
  ICON_WRAP_13,
  copyWithInlineFeedback,
} from "@/utils/icons";
import {
  computeAsciiDiagramFitFontSize,
  isAsciiDiagramBlock,
  measureAsciiDiagramColumns,
} from "@/utils/asciiDiagram";
import { isSourceAnchorComment } from "@/utils/anchorComment";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { openCodeBlockLangPicker } from "./langPicker";
import { buildPrintSourcePre } from "./driftDrawer";
import { pulseSelectionCopy } from "@/utils/copyFeedback";
import {
  claimInteractionFocus,
  createSurfaceId,
  registerInteractionSurface,
} from "@/editor/interactionBus";
import {
  clearOtherCodeBlockSelections,
  countMountedCmBlocks,
  getLatestEditorAnchorChecks,
  observeCodeBlockProximity,
  registerCodeBlockView,
  unregisterCodeBlockView,
  type CodeBlockRegistryEntry,
  type CodeLineScrollOptions,
} from "./codeBlockRegistry";
import { CodeBlockDriftController } from "./codeBlockDrift";
import { getCodeBlockPlugin } from "./codeBlockPlugins";
import { CodeBlockPreviewController } from "./codeBlockPreview";
import { getCachedMermaidDiagram, renderMermaidDiagram } from "./mermaidPreview";
import { renderWaveDromDiagram } from "@/viewer/wavedrom/renderWaveDrom";
import type { LightboxSvgDiagram } from "@/layout/ImageLightbox";

export {
  broadcastAnchorChecksToCodeBlocks,
  broadcastF8Highlights,
  broadcastSearchToCodeBlocks,
  broadcastThemeToCodeBlocks,
  broadcastViewModeToCodeBlocks,
  clearCodeBlockFocusHighlights,
  clearOtherCodeBlockSelections,
  enterCodeBlockFromProse,
  focusDriftDrawerForAnchor,
  getCodeBlockViewForDom,
  preparePrintSemantics,
  preparePrintSources,
  refreshCodeSemantics,
  syncAllDriftedCodeBlocks,
  syncSingleDriftAnchor,
  toggleDriftDrawerForAnchor,
  type CodeLineScrollOptions,
} from "./codeBlockRegistry";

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
  onOpenAsciiDiagram?: (code: string, title?: string) => void;
  onOpenSvgDiagram?: (diagram: LightboxSvgDiagram) => void;
  onOpenStructLayout?: (sel: InspectorSelection) => void;
  onAnchorSynced?: (label: string) => void;
}

/** Computes the minimal changed substring between `oldText` and `newText` to preserve CM6 folds & selections. */
function computeMinimalDiff(oldText: string, newText: string): {
  from: number;
  toOld: number;
  insert: string;
} {
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
    start++;
  }
  let endOld = oldText.length;
  let endNew = newText.length;
  while (
    endOld > start &&
    endNew > start &&
    oldText.charCodeAt(endOld - 1) === newText.charCodeAt(endNew - 1)
  ) {
    endOld--;
    endNew--;
  }
  return { from: start, toOld: endOld, insert: newText.slice(start, endNew) };
}

export class CodeBlockNodeView implements NodeView, CodeBlockRegistryEntry {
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
  private pluginToolbarSlot: HTMLSpanElement;
  private toggleBtn: HTMLButtonElement | null = null;
  private extractBtn: HTMLButtonElement | null = null;
  private darkAdaptBtn: HTMLButtonElement | null = null;
  private escBtn: HTMLButtonElement | null = null;
  private mountedPluginId: string | null = null;
  private fitBtn: HTMLButtonElement;
  private expandBtn: HTMLButtonElement;
  private wrapBtn: HTMLButtonElement;
  private collapseBtn: HTMLButtonElement;
  private collapsedBar: HTMLDivElement;
  private copyBtn: HTMLButtonElement;

  private cm: CMView | null = null;
  private placeholderEl: HTMLPreElement | null = null;
  private pendingSearch: { query: string; activeFrom?: number; activeTo?: number } | null = null;
  private langCompartment = new Compartment();
  private wrapCompartment = new Compartment();
  private diagramCompartment = new Compartment();
  private updating = false;
  private collapsed = false;
  private wrapped = false;
  private isAsciiDiagram = false;
  private diagramFit = false;
  private diagramResizeObs: ResizeObserver | null = null;
  private inactiveLines = new Set<number>();
  private interactions: CodeInteractions;
  private drift: CodeBlockDriftController;
  private preview: CodeBlockPreviewController;
  private started = false;
  private cmAnalysisStarted = false;
  private syntaxTimer?: number;
  private syntaxVersion = 0;
  private semanticVersion = 0;
  private analyzedVersion = -1;
  private semanticTimer: number | null = null;
  private jumpFlashTimer: number | null = null;
  private focusSeq = 0;
  private hasFocusHighlight = false;
  private closeLangPicker: (() => void) | null = null;
  private surfaceId: string;
  private unregisterSurface: (() => void) | null = null;
  private destroyed = false;
  private proximityObs: IntersectionObserver | null = null;
  private anchorInitRaf = 0;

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
      this.drift.toggleDrawer();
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

    this.pluginToolbarSlot = document.createElement("span");
    this.pluginToolbarSlot.style.display = "contents";
    actions.appendChild(this.pluginToolbarSlot);

    this.fitBtn = document.createElement("button");
    this.fitBtn.type = "button";
    this.fitBtn.className = "emde-tb-icon-btn emde-fit-btn";
    this.fitBtn.setAttribute("data-testid", "codeblock-fit-btn");
    this.fitBtn.innerHTML = ICON_FIT_13;
    this.fitBtn.title = "适应宽度";
    this.fitBtn.setAttribute("aria-label", "字符图适应宽度");
    this.fitBtn.setAttribute("aria-pressed", "false");
    this.fitBtn.style.display = "none";
    this.fitBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.setDiagramFit(!this.diagramFit);
    });
    actions.appendChild(this.fitBtn);

    this.expandBtn = document.createElement("button");
    this.expandBtn.type = "button";
    this.expandBtn.className = "emde-tb-icon-btn emde-expand-btn";
    this.expandBtn.setAttribute("data-testid", "codeblock-expand-btn");
    this.expandBtn.innerHTML = ICON_EXPAND_13;
    this.expandBtn.title = "全屏预览";
    this.expandBtn.setAttribute("aria-label", "全屏预览字符图");
    this.expandBtn.style.display = "none";
    this.expandBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.openDiagramLightbox();
    });
    actions.appendChild(this.expandBtn);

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

    this.drift = new CodeBlockDriftController({
      dom: this.dom,
      bodyEl: this.bodyEl,
      driftBtn: this.driftBtn,
      driftDrawerEl: this.driftDrawerEl,
      pmView: this.pmView,
      getNode: () => this.node,
      getPos: () => this.getPos(),
      getLang: () => this.lang(),
      ensureUncollapsedForDrawer: () => {
        if (this.collapsed) {
          this.collapsed = false;
          this.dom.classList.remove("is-collapsed");
          this.collapsedBar.style.display = "none";
          this.cmContainer.style.display = "block";
        }
      },
      onAnchorSynced: ctx.onAnchorSynced,
    });

    this.preview = new CodeBlockPreviewController({
      dom: this.dom,
      bodyEl: this.bodyEl,
      cmContainer: this.cmContainer,
      previewContainer: this.previewContainer,
      cspBadge: this.cspBadge,
      getEscBtn: () => this.escBtn,
      getToggleBtn: () => this.toggleBtn,
      getDarkAdaptBtn: () => this.darkAdaptBtn,
      isReadOnly: this.isReadOnly,
      getLang: () => this.lang(),
      getInfo: () => String(this.node.attrs.info || ""),
      isLiveAttr: () => Boolean(this.node.attrs.live),
      getCode: () => this.node.textContent,
      getTheme: () => this.ctx.getTheme(),
      getPos: () => this.getPos(),
      getDocPath: () => {
        const key = this.ctx.getDocKey();
        return key && !key.startsWith("untitled:") ? key : null;
      },
      getPeerCode: () => this.collectPeerCode() ?? "",
      onReplaceCode: (nextCode: string) => this.replaceCodeContent(nextCode),
      onSelectInspector: (sel) => this.ctx.onSelectInspector(sel),
      isCollapsed: () => this.collapsed,
      uncollapseSilently: () => {
        this.collapsed = false;
        this.dom.classList.remove("is-collapsed");
        this.collapseBtn.title = "折叠";
        this.collapseBtn.setAttribute("aria-label", "折叠代码块");
        this.collapsedBar.style.display = "none";
      },
      refreshWrapBtnVisibility: () => this.refreshWrapBtnVisibility(),
      onNotifyInspector: () => this.notifyInspector(),
      onBeforeShowSource: () => this.ensureCmStarted(),
      onFocusCode: () => this.ensureCmMounted().focus(),
      onExtractDiagram: ctx.onExtractDiagram,
    });
    this.syncBlockCapabilities();

    this.dom.addEventListener("mousedown", () => {
      claimInteractionFocus(this.surfaceId);
      clearOtherCodeBlockSelections(this);
      this.notifyInspector();
    });

    this.interactions = new CodeInteractions(ctx, this.surfaceId, {
      readOnly: this.isReadOnly,
      language: () => this.lang(),
      preview: () => this.preview.isShowing,
      peerCode: () => this.collectPeerCode(),
      anchor: () => {
        const anchor = this.drift.getPairedAnchorComment();
        if (!anchor) return null;
        return {
          src: anchor.src,
          startLine:
            this.drift.liveStartLine ??
            (Number(anchor.locatorLabel.match(/^L(\d+)/)?.[1]) || undefined),
        };
      },
      menu: () => ({
        collapsed: this.collapsed,
        isPreviewable: this.preview.isPreviewable(),
        isHtmlOrSvg: this.preview.isHtmlOrSvg(),
        onCopyAll: () => {
          copyWithInlineFeedback(this.node.textContent, this.copyBtn, this.copyBtn, 13);
        },
        wrapped: this.wrapped,
        onToggleWrap: this.isAsciiDiagram ? undefined : () => this.setWrapped(!this.wrapped),
        isAsciiDiagram: this.isAsciiDiagram,
        diagramFit: this.diagramFit,
        onToggleDiagramFit: this.isAsciiDiagram ? () => this.setDiagramFit(!this.diagramFit) : undefined,
        onExpandDiagram:
          (this.isAsciiDiagram && this.ctx.onOpenAsciiDiagram) ||
          this.expandableVectorPluginId() !== null
            ? () => this.openDiagramLightbox()
            : undefined,
        onToggleCollapse: () => this.setCollapsed(!this.collapsed),
        onTogglePreview: () => this.preview.setPreviewMode(!this.preview.isShowing),
        onExtractDiagram: this.isReadOnly ? undefined : () => void this.preview.triggerExtract(),
        darkAdaptLabel: this.preview.darkAdaptLabel,
        onToggleDarkAdapt: this.preview.canToggleDarkAdapt()
          ? () => this.preview.toggleDarkAdapt()
          : undefined,
        hasDrift: !this.isReadOnly && this.drift.hasDrift,
        onToggleDriftDiff: this.isReadOnly ? undefined : () => this.drift.toggleDrawer(),
      }),
    });
    this.dom.addEventListener("contextmenu", (e) => {
      if (!this.preview.isShowing && !this.collapsed && !this.cm) {
        this.ensureCmStarted();
      }
      this.interactions.openMenu(e);
    });

    this.cmContainer.addEventListener("mousedown", (ev) => {
      if (!this.destroyed && !this.cm && !this.preview.isShowing) {
        const cm = this.ensureCmStarted();
        cm.focus();
        const pos = cm.posAtCoords({ x: ev.clientX, y: ev.clientY });
        if (pos !== null) {
          cm.dispatch({ selection: { anchor: pos } });
        }
      }
    });

    registerCodeBlockView(this, this.pmView);

    this.unregisterSurface = registerInteractionSurface(this.surfaceId, () => {
      this.clearSelectionForce();
    });

    if (!this.isReadOnly) {
      this.dom.addEventListener("emde-open-lang-picker", () => {
        if (!this.destroyed) {
          this.openLangPicker({ immediateFocus: true, fromFenceTrigger: true });
        }
      });
      this.dom.addEventListener("emde-focus-code", () => {
        if (!this.destroyed && !this.preview.isShowing) {
          this.ensureCmStarted().focus();
        }
      });
    }

    const autoPreview = this.preview.shouldDefaultPreview();
    this.preview.setupIntersectionObserver();
    this.preview.setPreviewMode(autoPreview, false);
    this.refreshAsciiDiagramMode();

    // Mount up to 6 non-preview code blocks eagerly per document so small/medium docs and the
    // initial viewport have zero-delay CM6; defer CM6 on blocks #7+ (and ALL preview-default
    // blocks like reg/hex/wavedrom/mermaid/html live) using a lightweight static <pre> placeholder
    // BEFORE observing IntersectionObserver so off-screen blocks preserve true vertical height.
    const shouldMountCmNow =
      !autoPreview &&
      (typeof IntersectionObserver === "undefined" ||
        this.node.textContent.length === 0 ||
        countMountedCmBlocks(this.pmView) < 6);
    if (!autoPreview && !shouldMountCmNow) {
      this.renderStaticPlaceholder();
    } else if (shouldMountCmNow) {
      this.ensureCmMounted();
    }

    this.proximityObs = observeCodeBlockProximity(this.dom, this.pmView);
    if (!autoPreview && (!this.proximityObs || this.node.textContent.length === 0)) {
      this.startAnalysis();
    }

    const cachedAnchorChecks = getLatestEditorAnchorChecks(this.pmView);
    if (!this.isReadOnly && cachedAnchorChecks && cachedAnchorChecks.length > 0) {
      this.anchorInitRaf = requestAnimationFrame(() => {
        this.anchorInitRaf = 0;
        const latest = getLatestEditorAnchorChecks(this.pmView);
        if (!this.destroyed && latest && latest.length > 0) {
          this.applyAnchorChecks(latest);
        }
      });
    }
  }

  private renderStaticPlaceholder(): void {
    if (this.cm || this.placeholderEl) return;
    const pre = document.createElement("pre");
    pre.className = "emde-cm-placeholder";
    const text = this.node.textContent;
    pre.textContent = text.endsWith("\n") ? `${text} ` : text;
    this.placeholderEl = pre;
    this.cmContainer.appendChild(pre);
  }

  private ensureCmMounted(): CMView {
    if (this.cm) return this.cm;
    if (this.placeholderEl) {
      this.placeholderEl.remove();
      this.placeholderEl = null;
    }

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
        this.wrapCompartment.of(this.wrapped ? CMView.lineWrapping : []),
        this.diagramCompartment.of(this.isAsciiDiagram ? createAsciiDiagramExtension() : []),
        this.interactions.extensions(),
        createCodeBlockFocusExtension(),
        createCodeBlockSearchExtension(),
        createInactiveRegionsExtension(),
        createF8HighlightExtension(this.ctx.getF8Highlights(), this.ctx.onToggleF8Term),
        ...(this.isReadOnly ? [] : [createCloseBracketsExtension()]),
        cmKeymap.of(
          this.isReadOnly
            ? [...this.boundaryKeymap()]
            : [
                ...this.boundaryKeymap(),
                {
                  key: "Mod-z",
                  run: () => {
                    const applied = pmUndo(this.pmView.state, this.pmView.dispatch);
                    if (applied) this.syncFocusAfterHistoryStep();
                    return applied;
                  },
                },
                {
                  key: "Mod-y",
                  run: () => {
                    const applied = pmRedo(this.pmView.state, this.pmView.dispatch);
                    if (applied) this.syncFocusAfterHistoryStep();
                    return applied;
                  },
                },
                {
                  key: "Shift-Mod-z",
                  run: () => {
                    const applied = pmRedo(this.pmView.state, this.pmView.dispatch);
                    if (applied) this.syncFocusAfterHistoryStep();
                    return applied;
                  },
                },
                indentWithTab,
                ...defaultKeymap,
              ]
        ),
        CMView.updateListener.of((update) => this.forwardUpdate(update)),
        CMView.domEventHandlers({
          keydown: (ev, view) => {
            if (
              !this.isReadOnly &&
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
            if (this.cm && !this.cm.state.selection.main.empty) {
              pulseSelectionCopy(this.cm.dom.querySelector(".cm-selectionLayer"));
            }
            return false;
          },
        }),
      ],
    });

    const cm = new CMView({
      state: startState,
      parent: this.cmContainer,
    });
    this.cm = cm;

    cm.scrollDOM.addEventListener(
      "wheel",
      (ev: WheelEvent) => {
        if (!this.wrapped && ev.shiftKey && Math.abs(ev.deltaY) > 0) {
          cm.scrollDOM.scrollLeft += ev.deltaY;
          ev.preventDefault();
        }
      },
      { passive: false }
    );

    this.interactions.attach(cm);

    if (this.pendingSearch) {
      cm.dispatch({ effects: setCodeBlockSearchEffect.of(this.pendingSearch) });
    }
    if (this.isAsciiDiagram && this.diagramFit) {
      this.updateDiagramFitSize();
    }
    return cm;
  }

  private ensureCmStarted(): CMView {
    const cm = this.ensureCmMounted();
    if (!this.cmAnalysisStarted) {
      this.cmAnalysisStarted = true;
      this.scheduleSyntax(true);
      this.scheduleSemanticsRefresh();
    }
    return cm;
  }

  /**
   * Scroll the enclosing document container to a 1-based line inside this code block using
   * CodeMirror 6's native line-height model (works accurately even for virtualized offscreen lines)
   * and applies a CM6-managed focus decoration that survives measure / syntax updates.
   */
  public scrollToCodeLine(
    oneBasedLine: number,
    scrollContainer: HTMLElement | null,
    opts?: CodeLineScrollOptions
  ): boolean {
    if (this.destroyed) return false;
    if (this.collapsed) {
      this.setCollapsed(false);
    }
    if (this.preview.isShowing) {
      this.preview.setPreviewMode(false, false);
    }
    const cm = this.ensureCmStarted();
    this.startAnalysis();
    const clampedLine = Math.max(1, Math.min(cm.state.doc.lines, oneBasedLine));
    const lineInfo = cm.state.doc.line(clampedLine);
    const persistent = opts?.persistent ?? false;
    const flash = opts?.flash !== false;
    const reqSeq = ++this.focusSeq;

    if (this.jumpFlashTimer !== null) {
      window.clearTimeout(this.jumpFlashTimer);
      this.jumpFlashTimer = null;
    }

    if (persistent || flash) {
      this.hasFocusHighlight = true;
      cm.dispatch({
        effects: setCodeBlockFocusEffect.of({
          line: clampedLine,
          symbol: opts?.symbol,
          flash,
          flashSeq: reqSeq,
          persistent,
        }),
      });
      if (!persistent) {
        this.jumpFlashTimer = window.setTimeout(() => {
          this.jumpFlashTimer = null;
          if (!this.destroyed && this.focusSeq === reqSeq) {
            this.hasFocusHighlight = false;
            this.cm?.dispatch({ effects: setCodeBlockFocusEffect.of(null) });
          }
        }, 1100);
      }
    }

    const positionScroll = (instant: boolean) => {
      if (this.destroyed || !scrollContainer || !this.cm) return;
      const containerRect = scrollContainer.getBoundingClientRect();
      if (containerRect.height <= 0) return;
      const block = this.cm.lineBlockAt(lineInfo.from);
      const contentRect = this.cm.contentDOM.getBoundingClientRect();
      const targetTopInViewport = contentRect.top + block.top + block.height / 2;
      const rawTop =
        scrollContainer.scrollTop +
        (targetTopInViewport - containerRect.top) -
        containerRect.height / 2;
      const maxScroll = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
      const clamped = Math.max(0, Math.min(maxScroll, Math.round(rawTop)));
      if (instant) {
        if (Math.abs(scrollContainer.scrollTop - clamped) > 1) {
          scrollContainer.scrollTop = clamped;
        }
      } else {
        scrollContainer.scrollTo({
          top: clamped,
          behavior: "smooth",
        });
      }
      opts?.onScrolled?.();
    };

    positionScroll(Boolean(opts?.instant));

    if (scrollContainer && opts?.instant) {
      cm.requestMeasure({
        read: () => null,
        write: () => {
          if (this.destroyed || this.focusSeq !== reqSeq) return;
          if (opts?.shouldContinue && !opts.shouldContinue()) return;
          positionScroll(true);
        },
      });
    }
    return true;
  }

  public clearFocusHighlight(): void {
    ++this.focusSeq;
    if (this.jumpFlashTimer !== null) {
      window.clearTimeout(this.jumpFlashTimer);
      this.jumpFlashTimer = null;
    }
    if (!this.hasFocusHighlight) return;
    this.hasFocusHighlight = false;
    if (!this.destroyed && this.cm) {
      this.cm.dispatch({ effects: setCodeBlockFocusEffect.of(null) });
    }
  }

  public applySearchHighlight(
    query: string,
    activeLocalRange: { from: number; to: number } | null,
    scrollContainer: HTMLElement | null
  ): boolean {
    if (this.destroyed) return false;
    const trimmed = query.trim();
    if (!trimmed) {
      this.pendingSearch = null;
      this.cm?.dispatch({ effects: setCodeBlockSearchEffect.of(null) });
      return false;
    }
    const nextSearch = {
      query: trimmed,
      activeFrom: activeLocalRange?.from,
      activeTo: activeLocalRange?.to,
    };
    this.pendingSearch = nextSearch;
    if (activeLocalRange) {
      if (this.collapsed) this.setCollapsed(false);
      if (this.preview.isShowing) this.preview.setPreviewMode(false, false);
      const cm = this.ensureCmStarted();
      cm.dispatch({ effects: setCodeBlockSearchEffect.of(nextSearch) });
      if (scrollContainer) {
        const clampedFrom = Math.max(0, Math.min(activeLocalRange.from, cm.state.doc.length));
        const lineNo = cm.state.doc.lineAt(clampedFrom).number;
        return this.scrollToCodeLine(lineNo, scrollContainer, { flash: false, persistent: false });
      }
      return false;
    }
    if (this.cm) {
      this.cm.dispatch({ effects: setCodeBlockSearchEffect.of(nextSearch) });
    }
    return false;
  }

  public isCmMounted(): boolean {
    return this.cm !== null;
  }

  public isCodeEditable(): boolean {
    return !this.destroyed && !this.collapsed && !this.preview.isShowing;
  }

  public hoverAtPointer(hit: Element, pt: { x: number; y: number }): void {
    if (this.preview.isShowing || this.collapsed) return;
    if (!this.cm) {
      if (!this.cmContainer.contains(hit)) return;
      this.ensureCmStarted();
    }
    if (this.cm && this.cm.contentDOM.contains(hit)) {
      this.interactions.updateCtrlHoverAt(pt.x, pt.y);
    }
  }

  public startAnalysis(): void {
    if (this.started) return;
    this.started = true;
    this.proximityObs?.unobserve(this.dom);
    this.proximityObs = null;
    if (!this.preview.isShowing) {
      this.ensureCmStarted();
    }
  }

  private scheduleSyntax(immediate: boolean): void {
    const cm = this.cm;
    if (!cm) return;
    const version = ++this.syntaxVersion;
    window.clearTimeout(this.syntaxTimer);
    const run = () => {
      if (!this.cm) return;
      const paired = this.drift.getPairedAnchorComment();
      const anchor = paired?.src ? { anchorSrc: paired.src } : undefined;
      void syncTreeSitter(this.cm, this.lang(), () => version === this.syntaxVersion, anchor);
    };
    if (immediate) run();
    else this.syntaxTimer = window.setTimeout(run, 90);
  }

  public refreshSemantics(): void {
    if (this.cmAnalysisStarted && this.cm) this.scheduleSemanticsRefresh();
    else ++this.semanticVersion;
  }

  private lang(): string {
    return String(this.node.attrs.language || "").toLowerCase();
  }

  private isCStyleLang(): boolean {
    return isCLikeLang(this.lang());
  }

  private refreshStructBtnVisibility(): void {
    const show =
      this.isCStyleLang() &&
      this.ctx.getViewMode() !== "write" &&
      /\bstruct\b/.test(this.node.textContent);
    this.structBtn.style.display = show ? "inline-flex" : "none";
  }

  private syncFocusAfterHistoryStep(): void {
    if (this.destroyed) return;
    const pos = this.getPos();
    const sel = this.pmView.state.selection;
    const stillInside =
      pos !== undefined && sel.from >= pos && sel.to <= pos + this.node.nodeSize;
    if (!stillInside) {
      this.cm?.contentDOM.blur();
      this.pmView.focus();
    }
  }

  /**
   * Dynamically mounts/unmounts plugin toolbar controls (Esc, Preview/Source toggle,
   * Extract sidecar, Dark adapt, plus plugin custom actions) whenever block language changes.
   */
  private syncBlockCapabilities(): void {
    const spec = getCodeBlockPlugin(this.lang());
    const nextId = spec?.id ?? null;
    if (nextId === this.mountedPluginId) return;
    this.mountedPluginId = nextId;

    this.pluginToolbarSlot.textContent = "";
    this.escBtn = null;
    this.toggleBtn = null;
    this.extractBtn = null;
    this.darkAdaptBtn = null;

    if (!spec) return;

    if (spec.usesScrollPassthrough) {
      this.escBtn = document.createElement("button");
      this.escBtn.type = "button";
      this.escBtn.className = "emde-tb-btn";
      this.escBtn.textContent = "Esc";
      this.escBtn.style.display = "none";
      this.escBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.preview.deactivateSandbox();
      });
      this.pluginToolbarSlot.appendChild(this.escBtn);
    }

    this.toggleBtn = document.createElement("button");
    this.toggleBtn.type = "button";
    this.toggleBtn.className = "emde-tb-btn";
    this.toggleBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.preview.setPreviewMode(!this.preview.isShowing);
    });
    this.pluginToolbarSlot.appendChild(this.toggleBtn);

    if (spec.supportsExtract && !this.isReadOnly) {
      this.extractBtn = document.createElement("button");
      this.extractBtn.type = "button";
      this.extractBtn.className = "emde-tb-btn emde-tb-accent";
      this.extractBtn.innerHTML = `${ICON_EXTRACT_12}<span>抽离</span>`;
      this.extractBtn.setAttribute("aria-label", "抽离");
      this.extractBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.preview.triggerExtract();
      });
      this.pluginToolbarSlot.appendChild(this.extractBtn);
    }

    if (spec.supportsDarkAdapt) {
      this.darkAdaptBtn = document.createElement("button");
      this.darkAdaptBtn.type = "button";
      this.darkAdaptBtn.className = "emde-tb-icon-btn";
      this.darkAdaptBtn.setAttribute("data-testid", "sandbox-dark-adapt-btn");
      this.darkAdaptBtn.style.display = "none";
      this.darkAdaptBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.preview.toggleDarkAdapt();
      });
      this.pluginToolbarSlot.appendChild(this.darkAdaptBtn);
    }

    const extraActions = spec.getToolbarActions?.({
      isReadOnly: this.isReadOnly,
      showingPreview: this.preview.isShowing,
    });
    if (extraActions) {
      for (const act of extraActions) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = act.accent ? "emde-tb-btn emde-tb-accent" : "emde-tb-btn";
        btn.textContent = act.label;
        if (act.title) btn.title = act.title;
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          act.run();
        });
        this.pluginToolbarSlot.appendChild(btn);
      }
    }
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
        if (prev.type.name === "html_comment" && isSourceAnchorComment(String(prev.attrs.content))) {
          sourceAnchor = String(prev.attrs.content);
        }
      }
    } catch {
      // ignore
    }

    const base: Extract<InspectorSelection, { kind: "code" }> = {
      kind: "code",
      pos,
      language: this.lang() || "text",
      info: String(this.node.attrs.info || ""),
      lineCount,
      code,
      sourceAnchor,
    };
    const spec = getCodeBlockPlugin(this.lang());
    return spec?.inspectorPayload ? spec.inspectorPayload(base) : base;
  }

  private notifyInspector(): void {
    const sel = this.buildInspectorSelection();
    if (sel) {
      this.ctx.onSelectInspector(sel);
    }
  }

  private replaceCodeContent(nextCode: string): void {
    if (this.isReadOnly || this.destroyed) return;
    const pos = this.getPos();
    if (pos === undefined) return;
    const prev = this.node.textContent;
    if (prev === nextCode) return;
    const contentStart = pos + 1;
    const contentEnd = contentStart + this.node.content.size;
    const tr = this.pmView.state.tr;
    if (nextCode.length > 0) {
      tr.replaceWith(contentStart, contentEnd, this.pmView.state.schema.text(nextCode));
    } else {
      tr.delete(contentStart, contentEnd);
    }
    this.pmView.dispatch(closeHistory(tr));
  }

  private expandableVectorPluginId(): "mermaid" | "wavedrom" | null {
    if (this.collapsed || !this.preview.isShowing || !this.ctx.onOpenSvgDiagram) {
      return null;
    }
    const id = this.preview.activePlugin()?.id;
    if (id === "mermaid" || id === "wavedrom") return id;
    return null;
  }

  private refreshWrapBtnVisibility(): void {
    const hidden = this.preview.isShowing || this.collapsed;
    this.wrapBtn.style.display = hidden || this.isAsciiDiagram ? "none" : "";
    this.fitBtn.style.display = !hidden && this.isAsciiDiagram ? "" : "none";
    const canExpandAscii = !hidden && this.isAsciiDiagram && Boolean(this.ctx.onOpenAsciiDiagram);
    const vectorPluginId = this.expandableVectorPluginId();
    this.expandBtn.style.display = canExpandAscii || vectorPluginId !== null ? "" : "none";
    this.expandBtn.title = "全屏预览";
    this.expandBtn.setAttribute(
      "aria-label",
      vectorPluginId === "mermaid"
        ? "全屏预览 Mermaid 图表"
        : vectorPluginId === "wavedrom"
          ? "全屏预览 WaveDrom 时序图"
          : "全屏预览字符图"
    );
  }

  private refreshAsciiDiagramMode(): void {
    const next = !this.preview.isShowing && isAsciiDiagramBlock(this.lang(), this.node.textContent);
    const changed = next !== this.isAsciiDiagram;
    this.isAsciiDiagram = next;
    this.dom.classList.toggle("is-ascii-diagram", next);
    if (changed && this.cm) {
      this.cm.dispatch({
        effects: this.diagramCompartment.reconfigure(next ? createAsciiDiagramExtension() : []),
      });
    }
    if (next && this.wrapped) {
      this.setWrapped(false);
    }
    if (!next && this.diagramFit) {
      this.setDiagramFit(false);
    } else if (next && this.diagramFit) {
      this.updateDiagramFitSize();
    } else if (changed && this.cm) {
      this.cm.requestMeasure();
    }
    this.refreshWrapBtnVisibility();
  }

  private updateDiagramFitSize(): void {
    if (!this.diagramFit || !this.isAsciiDiagram || this.destroyed) return;
    const availW = Math.max(200, this.bodyEl.clientWidth - 28);
    const rootStyle = getComputedStyle(document.documentElement);
    const codePx = parseFloat(rootStyle.getPropertyValue("--emde-code-font-size")) || 14.5;
    const basePx = Math.max(11.5, codePx - 1);
    const { maxCols } = measureAsciiDiagramColumns(this.node.textContent);
    const fitPx = computeAsciiDiagramFitFontSize(basePx, availW, maxCols);
    this.dom.style.setProperty("--emde-diagram-fit-size", `${fitPx}px`);
    this.cm?.requestMeasure();
  }

  private setDiagramFit(next: boolean): void {
    if (this.diagramFit === next) return;
    this.diagramFit = next;
    this.dom.classList.toggle("is-diagram-fit", next);
    this.fitBtn.classList.toggle("active", next);
    this.fitBtn.setAttribute("aria-pressed", next ? "true" : "false");
    this.fitBtn.title = next ? "恢复原始尺寸" : "适应宽度";
    if (next) {
      this.updateDiagramFitSize();
      if (typeof ResizeObserver !== "undefined" && !this.diagramResizeObs) {
        this.diagramResizeObs = new ResizeObserver(() => {
          this.updateDiagramFitSize();
        });
        this.diagramResizeObs.observe(this.bodyEl);
      }
    } else {
      this.diagramResizeObs?.disconnect();
      this.diagramResizeObs = null;
      this.dom.style.removeProperty("--emde-diagram-fit-size");
      this.cm?.requestMeasure();
    }
  }

  private openDiagramLightbox(): void {
    const vectorPluginId = this.expandableVectorPluginId();
    if (vectorPluginId === "wavedrom") {
      const code = this.node.textContent;
      try {
        const rendered = renderWaveDromDiagram(code, "lb");
        this.ctx.onOpenSvgDiagram?.({
          svg: rendered.svg,
          width: rendered.width,
          height: rendered.height,
          title: rendered.title || "WaveDrom 时序图",
          sourceCode: code,
        });
      } catch {
        // Syntax error is already shown inline in the preview container
      }
      return;
    }
    if (vectorPluginId === "mermaid") {
      const code = this.node.textContent;
      const theme = this.ctx.getTheme();
      const cached = getCachedMermaidDiagram(code, theme);
      if (cached) {
        this.ctx.onOpenSvgDiagram?.({
          svg: cached.svg,
          width: cached.width,
          height: cached.height,
          title: "Mermaid 图表",
          sourceCode: code,
        });
        return;
      }
      void renderMermaidDiagram(code, theme)
        .then((rendered) => {
          if (this.destroyed) return;
          this.ctx.onOpenSvgDiagram?.({
            svg: rendered.svg,
            width: rendered.width,
            height: rendered.height,
            title: "Mermaid 图表",
            sourceCode: code,
          });
        })
        .catch(() => {
          // Syntax error is already shown inline in the preview container
        });
      return;
    }
    const { maxCols, lineCount } = measureAsciiDiagramColumns(this.node.textContent);
    this.ctx.onOpenAsciiDiagram?.(
      this.node.textContent,
      `字符图预览 · ${maxCols} 列 × ${lineCount} 行`
    );
  }

  private setWrapped(next: boolean): void {
    if (this.wrapped === next) return;
    const fromHeight =
      !this.collapsed && !this.preview.isShowing
        ? this.bodyEl.getBoundingClientRect().height
        : 0;
    this.wrapped = next;
    this.dom.classList.toggle("is-wrapped", next);
    this.wrapBtn.classList.toggle("active", next);
    this.wrapBtn.setAttribute("aria-pressed", next ? "true" : "false");
    this.cm?.dispatch({
      effects: this.wrapCompartment.reconfigure(next ? CMView.lineWrapping : []),
    });
    if (fromHeight > 0) {
      animateHeightTransition(this.bodyEl, fromHeight);
    }
  }

  private setCollapsed(next: boolean): void {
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
      if (this.preview.isShowing) {
        this.cmContainer.style.display = "none";
        this.previewContainer.style.display = "block";
        this.preview.ensureRenderedWhenUncollapsed();
        replayViewFadeIn(this.previewContainer);
      } else {
        this.previewContainer.style.display = "none";
        this.ensureCmStarted();
        this.cmContainer.style.display = "block";
        replayViewFadeIn(this.cmContainer);
      }
    }
    animateHeightTransition(this.bodyEl, fromHeight);
  }

  private openLangPicker(opts?: { immediateFocus?: boolean; fromFenceTrigger?: boolean }): void {
    if (this.closeLangPicker) {
      this.closeLangPicker();
      if (!opts?.fromFenceTrigger) return;
    }
    const fromFence = Boolean(opts?.fromFenceTrigger);
    const currentInfo = String(this.node.attrs.info || this.lang() || "text").trim();
    this.closeLangPicker = openCodeBlockLangPicker({
      anchorEl: this.langBadge,
      currentInfo,
      immediateFocus: opts?.immediateFocus,
      emptySelectsPlain: fromFence,
      onClosed: () => {
        this.closeLangPicker = null;
      },
      onDismissFocusCode: () => {
        if (!this.destroyed && !this.preview.isShowing) {
          this.ensureCmStarted().focus();
        }
      },
      onCancelEmpty: fromFence
        ? () => {
            if (!this.destroyed && this.node.textContent.length === 0) {
              this.revertEmptyBlockToParagraph();
            }
          }
        : undefined,
      onSelect: (nextInfoRaw) => {
        const trimmed = nextInfoRaw.trim();
        const isPlain = !trimmed || trimmed.toLowerCase() === "text";
        const nextInfo = isPlain ? "" : trimmed;
        const nextLang = isPlain ? "" : (nextInfo.split(/\s+/)[0] || "").toLowerCase();
        const nextLive = !isPlain && /\blive\b/.test(nextInfo);
        const pos = this.getPos();
        if (pos !== undefined) {
          const tr = this.pmView.state.tr.setNodeMarkup(pos, undefined, {
            ...this.node.attrs,
            info: nextInfo,
            language: nextLang,
            live: nextLive,
          });
          this.pmView.dispatch(fromFence ? tr : closeHistory(tr));
        }
        if (!this.destroyed && !this.preview.isShowing) {
          this.ensureCmStarted().focus();
        }
      },
    });
  }

  private revertEmptyBlockToParagraph(): boolean {
    if (this.isReadOnly) return false;
    const pos = this.getPos();
    if (pos === undefined) return false;
    const paraType = this.pmView.state.schema.nodes.paragraph;
    if (!paraType) return false;
    const tr = this.pmView.state.tr.replaceWith(pos, pos + this.node.nodeSize, paraType.create());
    tr.setSelection(TextSelection.create(tr.doc, Math.min(pos + 1, tr.doc.content.size - 1)));
    this.pmView.dispatch(tr.scrollIntoView());
    this.pmView.focus();
    return true;
  }

  private insertExitParagraph(dir: -1 | 1): boolean {
    if (this.isReadOnly) return false;
    const pos = this.getPos();
    if (pos === undefined) return false;
    const paraType = this.pmView.state.schema.nodes.paragraph;
    if (!paraType) return false;
    const insertAt = dir < 0 ? pos : pos + this.node.nodeSize;
    const tr = this.pmView.state.tr.insert(insertAt, paraType.create());
    tr.setSelection(TextSelection.create(tr.doc, insertAt + 1));
    this.pmView.dispatch(tr.scrollIntoView());
    this.pmView.focus();
    return true;
  }

  public applyF8Highlights(entries: F8HighlightEntry[]): void {
    this.cm?.dispatch({ effects: setF8HighlightsEffect.of(entries) });
  }

  public refreshTheme(_theme: ThemeMode): void {
    this.preview.onThemeChanged();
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
        const docSize = this.pmView.state.doc.content.size;
        if (!this.isReadOnly && ((dir < 0 && targetPos === 0) || (dir > 0 && targetPos === docSize))) {
          return this.insertExitParagraph(dir);
        }
        const selection = Selection.near(this.pmView.state.doc.resolve(targetPos), dir);
        // If Selection.near bounced back inside this same code block, synthesize an adjacent paragraph.
        if (
          !this.isReadOnly &&
          selection.from >= pos &&
          selection.to <= pos + this.node.nodeSize
        ) {
          return this.insertExitParagraph(dir);
        }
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
        key: "Backspace",
        run: (view: CMView): boolean => {
          if (this.isReadOnly || view.composing) return false;
          const sel = view.state.selection.main;
          if (!sel.empty || view.state.doc.length > 0) return false;
          return this.revertEmptyBlockToParagraph();
        },
      },
      {
        key: "Mod-Enter",
        run: () => {
          if (exitCode(this.pmView.state, this.pmView.dispatch)) {
            this.pmView.focus();
            return true;
          }
          return this.insertExitParagraph(1);
        },
      },
    ];
  }

  private forwardUpdate(update: { docChanged: boolean; state: EditorState; view: CMView }): void {
    if (this.isReadOnly || this.updating || !update.docChanged) return;
    const pos = this.getPos();
    if (pos === undefined) return;
    const offset = pos + 1;

    const newText = update.state.doc.toString();
    const oldText = this.node.textContent;
    if (newText !== oldText) {
      this.updating = true;
      try {
        const diff = computeMinimalDiff(oldText, newText);
        const tr = this.pmView.state.tr;
        const start = offset + diff.from;
        const end = offset + diff.toOld;
        if (diff.insert.length > 0) {
          tr.replaceWith(start, end, this.pmView.state.schema.text(diff.insert));
        } else {
          tr.delete(start, end);
        }
        this.pmView.dispatch(tr);
      } finally {
        this.updating = false;
      }
    }
  }

  public setSelection(anchor: number, head: number): void {
    // Never auto-explode a live HTML/SVG/Mermaid preview into raw source on stray selection sync
    if (this.preview.isShowing) {
      return;
    }
    const cm = this.ensureCmStarted();
    cm.focus();
    this.updating = true;
    try {
      cm.dispatch({ selection: { anchor, head } });
    } finally {
      this.updating = false;
    }
  }

  public update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false;
    const prevLang = this.lang();
    const prevLive = Boolean(this.node.attrs.live);
    const prevPluginId = this.mountedPluginId;
    const prevText = this.node.textContent;
    this.node = node;

    const nextLang = this.lang();
    const nextLive = Boolean(node.attrs.live);
    if (nextLang !== prevLang) this.dom.setAttribute("data-language", nextLang);
    const label = node.attrs.info || nextLang || "text";
    if (this.langBadge.textContent !== label) this.langBadge.textContent = label;

    if (nextLang !== prevLang || nextLive !== prevLive) {
      if (nextLang !== prevLang && this.cm) {
        this.cm.dispatch({
          effects: this.langCompartment.reconfigure(buildCodeSurfaceLanguageExtension(nextLang)),
        });
      }
      this.syncBlockCapabilities();
      this.preview.syncCapabilities(prevPluginId, nextLive !== prevLive);
    }

    const newText = node.textContent;
    if (this.cm) {
      const currentCmText = this.cm.state.doc.toString();
      if (!this.updating && newText !== currentCmText) {
        this.updating = true;
        try {
          const diff = computeMinimalDiff(currentCmText, newText);
          this.cm.dispatch({
            changes: { from: diff.from, to: diff.toOld, insert: diff.insert },
          });
        } finally {
          this.updating = false;
        }
      }
    } else if (this.placeholderEl) {
      const display = newText.endsWith("\n") ? `${newText} ` : newText;
      if (this.placeholderEl.textContent !== display) {
        this.placeholderEl.textContent = display;
      }
    }

    if (newText !== prevText || this.lang() !== prevLang) {
      this.refreshStructBtnVisibility();
      this.preview.onContentChanged();
      this.refreshAsciiDiagramMode();
      if (!this.preview.isShowing) {
        if (this.cmAnalysisStarted && this.cm) {
          this.scheduleSyntax(this.lang() !== prevLang);
          this.scheduleSemanticsRefresh();
        } else if (this.started) {
          this.ensureCmStarted();
        }
      }
    }

    return true;
  }

  private scheduleSemanticsRefresh(): void {
    const version = ++this.semanticVersion;
    if (this.semanticTimer !== null) {
      window.clearTimeout(this.semanticTimer);
      this.semanticTimer = null;
    }
    if (
      !this.isCStyleLang() ||
      this.ctx.getViewMode() === "write" ||
      !this.node.textContent.includes("#if")
    ) {
      if (!this.inactiveLines.size) return;
      this.inactiveLines.clear();
      this.cm?.dispatch({ effects: setInactiveRegionsEffect.of([]) });
      return;
    }
    this.semanticTimer = window.setTimeout(() => {
      this.semanticTimer = null;
      void this.analyzeRegions(version);
    }, 80);
  }

  public async ensurePrintSemantics(): Promise<void> {
    if (
      !this.isCStyleLang() ||
      this.ctx.getViewMode() === "write" ||
      !this.node.textContent.includes("#if") ||
      this.analyzedVersion === this.semanticVersion
    ) {
      return;
    }
    if (this.semanticTimer !== null) window.clearTimeout(this.semanticTimer);
    this.semanticTimer = null;
    this.ensureCmMounted();
    await this.analyzeRegions(this.semanticVersion);
  }

  private collectPeerCode(): string | undefined {
    return collectCLikePeerCode(this.pmView.state.doc, this.getPos());
  }

  private async analyzeRegions(version: number): Promise<void> {
    if (!this.dom.isConnected || !this.cm) return;
    const current = () =>
      version === this.semanticVersion &&
      this.dom.isConnected &&
      this.cm !== null &&
      this.ctx.getViewMode() !== "write";
    const ok = await syncCodeSemantics(this.cm, current, {
      language: this.lang(),
      peerCode: this.collectPeerCode(),
      docPath: this.ctx.getDocKey() || null,
      allowClangd: this.ctx.getViewMode() !== "write",
      showInactive: this.ctx.getViewMode() !== "write",
      includeSyntax: false,
      inactiveLinesOut: this.inactiveLines,
    });
    if (ok && current()) {
      this.analyzedVersion = version;
    }
  }

  public refreshViewMode(_mode: ViewMode): void {
    this.refreshStructBtnVisibility();
    this.refreshSemantics();
  }

  public setPrintSource(printing: boolean): void {
    this.dom.querySelector(".emde-print-source")?.remove();
    if (!printing || (this.preview.isShowing && !this.collapsed)) return;
    const pre = buildPrintSourcePre(
      this.cm ? this.cm.state.doc.toString() : this.node.textContent,
      this.lang() || "text",
      this.isCStyleLang(),
      this.inactiveLines
    );
    this.dom.appendChild(pre);
  }

  public applyAnchorChecks(results: AnchorCheckResult[]): void {
    this.drift.applyAnchorChecks(results);
  }

  public matchesAnchor(src: string, locatorLabel: string): boolean {
    return this.drift.matchesAnchor(src, locatorLabel);
  }

  public toggleDriftDrawerPublic(): void {
    this.drift.toggleDrawer();
  }

  public focusAndOpenDriftDrawerPublic(): void {
    this.drift.focusAndOpenDrawer();
  }

  public syncIfDrifted(): boolean {
    return this.drift.syncIfDrifted();
  }

  public selectNode(): void {
    this.dom.classList.add("ProseMirror-selectednode");
    this.notifyInspector();
  }

  public deselectNode(): void {
    this.dom.classList.remove("ProseMirror-selectednode");
  }

  public clearSelectionIfInactive(): void {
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

  public stopEvent(event: Event): boolean {
    return this.dom.contains(event.target as Node);
  }

  public ignoreMutation(): boolean {
    return true;
  }

  public destroy(): void {
    this.destroyed = true;
    this.interactions.destroy();
    if (this.semanticTimer !== null) {
      window.clearTimeout(this.semanticTimer);
      this.semanticTimer = null;
    }
    if (this.jumpFlashTimer !== null) {
      window.clearTimeout(this.jumpFlashTimer);
      this.jumpFlashTimer = null;
    }
    this.closeLangPicker?.();
    this.drift.destroy();
    this.preview.destroy();
    window.clearTimeout(this.syntaxTimer);
    ++this.syntaxVersion;
    ++this.semanticVersion;
    if (this.anchorInitRaf) {
      cancelAnimationFrame(this.anchorInitRaf);
      this.anchorInitRaf = 0;
    }
    this.diagramResizeObs?.disconnect();
    this.diagramResizeObs = null;
    this.proximityObs?.unobserve(this.dom);
    this.proximityObs = null;
    this.unregisterSurface?.();
    unregisterCodeBlockView(this, this.pmView);
    if (this.placeholderEl) {
      this.placeholderEl.remove();
      this.placeholderEl = null;
    }
    this.cm?.destroy();
    this.cm = null;
  }
}
