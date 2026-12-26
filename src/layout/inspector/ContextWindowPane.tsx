import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ListX,
  Maximize2,
  Minimize2,
  WrapText,
  X,
} from "lucide-react";
import { Compartment, EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  drawSelection,
  gutterLineClass,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { selectAll } from "@codemirror/commands";
import type { OpenLightboxFn } from "@/layout/ImageLightbox";
import type { FindReferences } from "@/services/references";
import { fileLanguage, markdownPath } from "@/services/fileLanguage";
import type {
  ContextMenuEntry,
  F8HighlightEntry,
  MacroEvalResult,
  SymbolLocation,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { ProseMirrorEditor, type ProseMirrorEditorHandle } from "@/editor/ProseMirrorEditor";
import { prepareMath } from "@/viewers/MathNodeView";
import { pulseSelectionCopy, writeClipboardSafe } from "@/utils/copyFeedback";
import { CodeInteractions } from "@/codeblock/codeInteractions";
import { hideCtrlHoverPeek, isCtrlNavActive } from "@/codeblock/ctrlHoverPeek";
import { openFloatingBitCalculator } from "@/codeblock/engineeringDashboard";
import {
  createF8HighlightExtension,
  setF8HighlightsEffect,
} from "@/codeblock/f8Highlight";
import {
  createInactiveRegionsExtension,
  setInactiveRegionsEffect,
} from "@/codeblock/inactiveRegions";
import {
  subscribeSemanticsRefresh,
  syncCodeSemantics,
} from "@/codeblock/codeSemantics";
import { buildCodeSurfaceLanguageExtension } from "@/codeblock/treeSitterPlugin";
import {
  claimInteractionFocus,
  createSurfaceId,
  registerInteractionSurface,
} from "@/editor/interactionBus";
import { syntaxKindToClass, tokenizeCodeLine } from "@/utils/syntaxHighlight";
import { scrollElementHorizontalWithinContainer } from "@/utils/scrollWithin";
import {
  formatSymbolOriginLabel,
  isRealFileOrigin,
  isSnippetOrDocumentOrigin,
  isVirtualMacroOrigin,
} from "@/utils/symbolOrigin";
import { MacroBitCard } from "./MacroBitCard";
import {
  buildContextFocusKey,
  type ContextHistoryState,
  type ContextScrollMemory,
  type ContextWindowEntry,
} from "./types";

interface CtxFocusSpec {
  startDocLine: number;
  endDocLine: number;
  lineOffset: number;
  showFocus: boolean;
  flash: boolean;
}

const setCtxFocusEffect = StateEffect.define<CtxFocusSpec | null>();

class FocusGutterMarker extends GutterMarker {
  elementClass = "is-focus-lno";
}

const focusGutterMarker = new FocusGutterMarker();

function buildFocusDecorations(state: EditorState, spec: CtxFocusSpec | null): {
  lines: DecorationSet;
  gutter: RangeSet<GutterMarker>;
} {
  if (!spec || state.doc.lines === 0) {
    return { lines: Decoration.none, gutter: RangeSet.empty };
  }
  const fromLine = Math.max(1, Math.min(spec.startDocLine, state.doc.lines));
  const toLine = Math.max(fromLine, Math.min(spec.endDocLine, state.doc.lines));
  const cls = spec.showFocus
    ? spec.flash
      ? "is-focus-line is-focus-flash"
      : "is-focus-line"
    : "";
  const lineRanges: ReturnType<Decoration["range"]>[] = [];
  const gutterRanges: ReturnType<GutterMarker["range"]>[] = [];
  for (let n = fromLine; n <= toLine; n++) {
    const pos = state.doc.line(n).from;
    lineRanges.push(
      Decoration.line({
        ...(cls ? { class: cls } : {}),
        attributes: {
          "data-target-line": "true",
          "data-line": String(n + spec.lineOffset),
        },
      }).range(pos)
    );
    if (spec.showFocus) {
      gutterRanges.push(focusGutterMarker.range(pos));
    }
  }
  return {
    lines: Decoration.set(lineRanges),
    gutter: gutterRanges.length ? RangeSet.of(gutterRanges) : RangeSet.empty,
  };
}

const ctxFocusField = StateField.define<{
  spec: CtxFocusSpec | null;
  lines: DecorationSet;
  gutter: RangeSet<GutterMarker>;
}>({
  create: () => ({ spec: null, lines: Decoration.none, gutter: RangeSet.empty }),
  update(value, tr) {
    let spec = value.spec;
    let changed = tr.docChanged;
    for (const eff of tr.effects) {
      if (eff.is(setCtxFocusEffect)) {
        spec = eff.value;
        changed = true;
      }
    }
    if (!changed) return value;
    const built = buildFocusDecorations(tr.state, spec);
    return { spec, lines: built.lines, gutter: built.gutter };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (v) => v.lines),
    gutterLineClass.from(field, (v) => v.gutter),
  ],
});

interface ContextWindowPaneProps {
  currentCtx: ContextWindowEntry;
  contextHistory: ContextHistoryState;
  docKey: string;
  theme: ThemeMode;
  viewMode: ViewMode;
  f8Highlights: F8HighlightEntry[];
  onOpenLightbox?: OpenLightboxFn;
  onOpenLink?: (href: string) => void;
  isExpandedWidth: boolean;
  copiedKey: string | null;
  scrollMemoryRef: React.MutableRefObject<ContextScrollMemory>;
  ctxCodeRef: React.MutableRefObject<HTMLDivElement | null>;
  onToggleExpandWidth: () => void;
  onTrackSymbol: (
    symbolName: string,
    contextCode?: string,
    origin?: { anchorSrc?: string; line?: number; col?: number }
  ) => void;
  onOpenSymbolContext: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onFindReferences: FindReferences;
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  onContextBack: () => void;
  onContextForward: () => void;
  onContextJumpIndex: (idx: number) => void;
  onCloseContextIndex: (idx: number) => void;
  onClearContext: () => void;
  onCopyInline: (key: string, val: string) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
}

export const ContextWindowPane: React.FC<ContextWindowPaneProps> = React.memo(
  ({
    currentCtx,
    contextHistory,
    docKey,
    theme,
    viewMode,
    f8Highlights,
    onOpenLightbox,
    onOpenLink,
    isExpandedWidth,
    copiedKey,
    scrollMemoryRef,
    ctxCodeRef,
    onToggleExpandWidth,
    onTrackSymbol,
    onOpenSymbolContext,
    onFindReferences,
    onToggleF8Term,
    onClearAllF8,
    onContextBack,
    onContextForward,
    onContextJumpIndex,
    onCloseContextIndex,
    onClearContext,
    onCopyInline,
    onOpenContextMenu,
  }) => {
    const [wrapCode, setWrapCode] = useState<boolean>(true);
    const [mdViewMode, setMdViewMode] = useState<"rendered" | "source">("rendered");
    const crumbRef = useRef<HTMLDivElement | null>(null);
    const hostRef = useRef<HTMLDivElement | null>(null);
    const pmHostRef = useRef<HTMLDivElement | null>(null);
    const pmEditorRef = useRef<ProseMirrorEditorHandle | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const langCompartment = useRef(new Compartment());
    const lineNumCompartment = useRef(new Compartment());
    const wrapCompartment = useRef(new Compartment());
    const mountedLangKeyRef = useRef<string>("");
    const mountedLineNumKeyRef = useRef<string>("");
    const prevWrapCodeRef = useRef<boolean>(wrapCode);
    const freshMountRef = useRef<boolean>(false);
    const prevShowRenderedRef = useRef<boolean>(false);
    const semanticsSeqRef = useRef(0);

    const ctxOrigin = currentCtx.location.origin;
    const ctxRelPath = currentCtx.location.relPath;
    const isRealAnchorCtx = isRealFileOrigin(ctxOrigin) && Boolean(ctxRelPath);
    const isVirtualMacroCtx =
      isVirtualMacroOrigin(ctxOrigin) || currentCtx.location.startLine <= 0;
    const displayCtxRelPath = formatSymbolOriginLabel(ctxOrigin, ctxRelPath);
    const ctxStartLine = currentCtx.location.startLine;
    const firstLineNo = currentCtx.location.contextLines[0]?.lineNo ?? 1;
    const lineOffset = isVirtualMacroCtx ? 0 : Math.max(0, firstLineNo - 1);
    const ctxFocusKey = buildContextFocusKey(
      currentCtx,
      contextHistory.index,
      contextHistory.focusSeq
    );
    const ctxFullCode = useMemo(
      () => currentCtx.location.contextLines.map((l) => l.text).join("\n"),
      [currentCtx]
    );
    const ctxLang = useMemo(() => {
      if (isVirtualMacroCtx) return "c";
      if (currentCtx.location.language) return currentCtx.location.language;
      if (isSnippetOrDocumentOrigin(ctxOrigin)) return "c";
      if (markdownPath.test(ctxRelPath)) return "markdown";
      const detected = fileLanguage(ctxRelPath);
      return detected === "text" ? "c" : detected;
    }, [ctxOrigin, ctxRelPath, currentCtx.location.language, isVirtualMacroCtx]);
    const isMarkdownCtx = ctxLang === "markdown" && !isVirtualMacroCtx;
    const showRenderedMd = isMarkdownCtx && mdViewMode === "rendered";
    const [mountedMdPath, setMountedMdPath] = useState<string | null>(null);
    useEffect(() => {
      if (!isMarkdownCtx) {
        setMountedMdPath(null);
      } else if (showRenderedMd) {
        setMountedMdPath(ctxRelPath);
      }
    }, [isMarkdownCtx, showRenderedMd, ctxRelPath]);
    const shouldRenderMdPreview =
      isMarkdownCtx && (showRenderedMd || mountedMdPath === ctxRelPath);
    const handleTrackPreviewSymbol = useCallback(
      (sym: string, code?: string) => onTrackSymbol(sym, code),
      [onTrackSymbol]
    );

    const defSpan = Math.max(
      1,
      currentCtx.location.endLine - currentCtx.location.startLine + 1
    );
    const hasSurroundingContext = currentCtx.location.contextLines.length > defSpan;
    const isBlockHighlight =
      (currentCtx.location.kind === "struct" ||
        currentCtx.location.kind === "union" ||
        currentCtx.location.kind === "enum") &&
      defSpan > 1 &&
      defSpan <= 60;
    const startDocLine = Math.max(1, ctxStartLine - lineOffset);
    const endDocLine = isBlockHighlight
      ? Math.max(startDocLine, currentCtx.location.endLine - lineOffset)
      : startDocLine;
    const showFocusRow =
      currentCtx.location.kind !== "header" &&
      (hasSurroundingContext || currentCtx.location.kind === "reference");

    // Live refs read by CodeMirror extensions & shared CodeInteractions without remounting CM6
    const stateRef = useRef({
      docKey,
      viewMode,
      f8Highlights,
      wrapCode,
      ctxLang,
      ctxRelPath,
      isRealAnchorCtx,
      displayCtxRelPath,
      isVirtualMacroCtx,
      firstLineNo,
      lineOffset,
      ctxFullCode,
      hasHistory: contextHistory.entries.length > 1,
      onOpenSymbolContext,
      onFindReferences,
      onToggleF8Term,
      onClearAllF8,
      onClearContext,
      onOpenContextMenu,
    });
    useLayoutEffect(() => {
      stateRef.current = {
        docKey,
        viewMode,
        f8Highlights,
        wrapCode,
        ctxLang,
        ctxRelPath,
        isRealAnchorCtx,
        displayCtxRelPath,
        isVirtualMacroCtx,
        firstLineNo,
        lineOffset,
        ctxFullCode,
        hasHistory: contextHistory.entries.length > 1,
        onOpenSymbolContext,
        onFindReferences,
        onToggleF8Term,
        onClearAllF8,
        onClearContext,
        onOpenContextMenu,
      };
    });

    const runSemantics = () => {
      const view = viewRef.current;
      if (!view) return;
      const seq = ++semanticsSeqRef.current;
      const cur = stateRef.current;
      const anchorSrc = cur.isRealAnchorCtx ? cur.ctxRelPath : null;
      const expectedCode = view.state.doc.toString();
      const isCurrent = () =>
        seq === semanticsSeqRef.current &&
        viewRef.current === view &&
        view.state.doc.toString() === expectedCode;
      void syncCodeSemantics(view, isCurrent, {
        language: cur.ctxLang,
        relPath: anchorSrc && cur.firstLineNo === 1 ? anchorSrc : null,
        anchorSrc,
        anchorStartLine: cur.firstLineNo,
        allowClangd: cur.viewMode !== "write" && !cur.isVirtualMacroCtx,
        showInactive: cur.viewMode !== "write" && !cur.isVirtualMacroCtx,
      });
    };

    // Mount ONE persistent read-only CodeMirror 6 view reusing the exact shared EMDE engine
    useLayoutEffect(() => {
      const host = hostRef.current;
      if (!host) return;
      const cur = stateRef.current;
      const surfaceId = createSurfaceId("ctx");

      const interactions = new CodeInteractions(
        {
          getDocKey: () => stateRef.current.docKey,
          getViewMode: () => stateRef.current.viewMode,
          onFindReferences: (q) => stateRef.current.onFindReferences(q),
          getF8Highlights: () => stateRef.current.f8Highlights,
          onToggleF8Term: (term, clearOnly) => stateRef.current.onToggleF8Term(term, clearOnly),
          onClearAllF8: () => stateRef.current.onClearAllF8(),
          onOpenContextMenu: (x, y, items) => stateRef.current.onOpenContextMenu(x, y, items),
          onOpenSymbolContext: (loc, macro) => stateRef.current.onOpenSymbolContext(loc, macro),
        },
        surfaceId,
        {
          readOnly: true,
          language: () => stateRef.current.ctxLang,
          anchor: () => {
            const s = stateRef.current;
            return s.isRealAnchorCtx
              ? { src: s.ctxRelPath, startLine: s.firstLineNo }
              : null;
          },
          lineOffset: () => stateRef.current.lineOffset,
          isVirtual: () => stateRef.current.isVirtualMacroCtx,
          onCopyPath: (clickedLineNo) => {
            const s = stateRef.current;
            writeClipboardSafe(
              s.isVirtualMacroCtx ? s.displayCtxRelPath : `${s.displayCtxRelPath}:${clickedLineNo}`
            );
          },
          menu: () => ({
            collapsed: false,
            isPreviewable: false,
            isHtmlOrSvg: false,
            onCopyAll: () => writeClipboardSafe(stateRef.current.ctxFullCode),
            wrapped: stateRef.current.wrapCode,
            onToggleWrap: () => setWrapCode((v) => !v),
            hasHistory: stateRef.current.hasHistory,
            onClearHistory: () => stateRef.current.onClearContext(),
          }),
        }
      );

      mountedLangKeyRef.current = `${cur.ctxLang}:${cur.isVirtualMacroCtx ? 1 : 0}`;
      mountedLineNumKeyRef.current = `${cur.isVirtualMacroCtx ? 1 : 0}:${cur.lineOffset}`;

      const state = EditorState.create({
        doc: cur.ctxFullCode,
        extensions: [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ tabindex: "0" }),
          EditorState.tabSize.of(4),
          lineNumCompartment.current.of(
            cur.isVirtualMacroCtx
              ? []
              : lineNumbers({ formatNumber: (n) => String(n + stateRef.current.lineOffset) })
          ),
          langCompartment.current.of(
            buildCodeSurfaceLanguageExtension(cur.ctxLang, cur.isVirtualMacroCtx)
          ),
          wrapCompartment.current.of(cur.wrapCode ? EditorView.lineWrapping : []),
          ctxFocusField,
          createInactiveRegionsExtension(),
          createF8HighlightExtension(cur.f8Highlights, (term, clearOnly) =>
            stateRef.current.onToggleF8Term(term, clearOnly)
          ),
          interactions.extensions(),
          drawSelection({ drawRangeCursor: false }),
          keymap.of([{ key: "Mod-a", run: selectAll }]),
          EditorView.updateListener.of((u) => {
            if (u.selectionSet) {
              u.view.dom.classList.toggle("cm-has-selection", !u.state.selection.main.empty);
            }
          }),
          EditorView.domEventHandlers({
            mousedown: () => {
              claimInteractionFocus(surfaceId);
              return false;
            },
            copy: (_ev, cmView) => {
              if (!cmView.state.selection.main.empty) {
                pulseSelectionCopy(cmView.dom.querySelector(".cm-selectionLayer"));
              }
              return false;
            },
          }),
        ],
      });

      const view = new EditorView({ state, parent: host });
      viewRef.current = view;
      freshMountRef.current = true;
      ctxCodeRef.current = view.scrollDOM as HTMLDivElement;
      interactions.attach(view);

      const onMenu = (ev: MouseEvent) => interactions.openMenu(ev);
      host.addEventListener("contextmenu", onMenu);

      const onWheel = (ev: WheelEvent) => {
        if (!stateRef.current.wrapCode && ev.shiftKey && Math.abs(ev.deltaY) > 0) {
          view.scrollDOM.scrollLeft += ev.deltaY;
          ev.preventDefault();
        }
      };
      view.scrollDOM.addEventListener("wheel", onWheel, { passive: false });

      const unregisterSurface = registerInteractionSurface(surfaceId, () => {
        const sel = view.state.selection.main;
        if (!sel.empty) view.dispatch({ selection: { anchor: sel.head } });
      });
      const unsubSemantics = subscribeSemanticsRefresh(() => runSemantics());

      return () => {
        ++semanticsSeqRef.current;
        unsubSemantics();
        unregisterSurface();
        host.removeEventListener("contextmenu", onMenu);
        view.scrollDOM.removeEventListener("wheel", onWheel);
        interactions.destroy();
        if (ctxCodeRef.current === view.scrollDOM) {
          ctxCodeRef.current = null;
        }
        view.destroy();
        viewRef.current = null;
      };
    }, [ctxCodeRef]);

    // Sync document content, language/line-number compartments, focus line, smart scroll, and semantics
    useLayoutEffect(() => {
      const view = viewRef.current;
      if (!view) return;

      const docChanged = view.state.doc.toString() !== ctxFullCode;
      const langKey = `${ctxLang}:${isVirtualMacroCtx ? 1 : 0}`;
      const lineNumKey = `${isVirtualMacroCtx ? 1 : 0}:${lineOffset}`;
      const effects: StateEffect<unknown>[] = [];

      if (mountedLangKeyRef.current !== langKey) {
        mountedLangKeyRef.current = langKey;
        effects.push(langCompartment.current.reconfigure(buildCodeSurfaceLanguageExtension(ctxLang, isVirtualMacroCtx)));
      }
      if (mountedLineNumKeyRef.current !== lineNumKey) {
        mountedLineNumKeyRef.current = lineNumKey;
        effects.push(
          lineNumCompartment.current.reconfigure(
            isVirtualMacroCtx
              ? []
              : lineNumbers({ formatNumber: (n) => String(n + stateRef.current.lineOffset) })
          )
        );
      }
      if (docChanged) {
        effects.push(setInactiveRegionsEffect.of([]));
      }

      const mem = scrollMemoryRef.current;
      const switchedFromRendered = prevShowRenderedRef.current && !showRenderedMd;
      prevShowRenderedRef.current = showRenderedMd;
      const justMounted = freshMountRef.current || switchedFromRendered;
      freshMountRef.current = false;
      const restoreTabScroll =
        !switchedFromRendered &&
        mem.tabReturnScroll &&
        mem.tabReturnScroll.focusKey === ctxFocusKey
          ? mem.tabReturnScroll.scrollTop
          : null;
      mem.tabReturnScroll = null;
      const alreadyFlashed =
        restoreTabScroll !== null ||
        (mem.lastFlashedFocusKey === ctxFocusKey && !switchedFromRendered);
      effects.push(
        setCtxFocusEffect.of({
          startDocLine,
          endDocLine,
          lineOffset,
          showFocus: showFocusRow,
          flash: !alreadyFlashed && showFocusRow,
        })
      );

      view.dispatch({
        ...(docChanged ? { changes: { from: 0, to: view.state.doc.length, insert: ctxFullCode } } : {}),
        effects,
      });

      if (showRenderedMd) {
        return;
      }
      ctxCodeRef.current = view.scrollDOM as HTMLDivElement;

      let settleObserver: ResizeObserver | null = null;
      let userInteracted = false;
      let settlePasses = 0;
      const MAX_SETTLE_PASSES = 12;
      const scroller = view.scrollDOM;
      const stopAutoCenter = () => {
        if (settleObserver) {
          settleObserver.disconnect();
          settleObserver = null;
        }
      };
      const onUserScrollIntent = () => {
        userInteracted = true;
        stopAutoCenter();
      };
      scroller.addEventListener("wheel", onUserScrollIntent, { passive: true });
      scroller.addEventListener("pointerdown", onUserScrollIntent, { passive: true });
      scroller.addEventListener("touchstart", onUserScrollIntent, { passive: true });
      scroller.addEventListener("keydown", onUserScrollIntent, { passive: true });

      const clampedStart = Math.max(1, Math.min(startDocLine, view.state.doc.lines));
      const clampedEnd = Math.max(clampedStart, Math.min(endDocLine, view.state.doc.lines));
      const firstPos = view.state.doc.line(clampedStart).from;
      const lastPos = view.state.doc.line(clampedEnd).to;

      const scheduleRecenter = () => {
        if (userInteracted || viewRef.current !== view || settlePasses >= MAX_SETTLE_PASSES) {
          stopAutoCenter();
          return;
        }
        view.requestMeasure({
          read: (cmView) => {
            const scRect = scroller.getBoundingClientRect();
            if (scRect.height <= 0) return null;
            const c1 = cmView.coordsAtPos(firstPos);
            if (!c1) {
              return { needsScrollIntoView: true as const };
            }
            const c2 = cmView.coordsAtPos(lastPos);
            const blockH =
              c2 && c2.bottom >= c1.top
                ? c2.bottom - c1.top
                : Math.max(18, c1.bottom - c1.top);
            const desiredY =
              scRect.top +
              (blockH < scRect.height - 32
                ? Math.max(24, (scRect.height - blockH) / 2)
                : 20);
            return {
              needsScrollIntoView: false as const,
              delta: c1.top - desiredY,
            };
          },
          write: (measured, cmView) => {
            if (!measured || userInteracted || viewRef.current !== cmView) return;
            settlePasses++;
            if (measured.needsScrollIntoView) {
              cmView.dispatch({
                effects: EditorView.scrollIntoView(firstPos, { y: "center" }),
              });
              return;
            }
            if (Math.abs(measured.delta) > 3) {
              const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
              scroller.scrollTop = Math.max(
                0,
                Math.min(maxScroll, scroller.scrollTop + measured.delta)
              );
            }
          },
        });
      };

      if (restoreTabScroll !== null) {
        mem.prevRelPath = ctxRelPath;
        scroller.scrollTop = restoreTabScroll;
      } else {
        const sameFile = !justMounted && !docChanged && mem.prevRelPath === ctxRelPath && ctxRelPath !== "";
        mem.prevRelPath = ctxRelPath;
        const isRef = currentCtx.location.kind === "reference";

        if (isRef) {
          view.dispatch({
            selection: { anchor: firstPos },
            effects: EditorView.scrollIntoView(firstPos, { y: "center" }),
          });
          view.contentDOM.focus({ preventScroll: true });
        }

        // Only skip scrolling on same-file jumps when real rendered DOM coordinates confirm
        // the target block is already comfortably inside the visible viewport.
        let alreadyClearlyVisible = false;
        if (sameFile && !isRef) {
          const scRect = scroller.getBoundingClientRect();
          const c1 = view.coordsAtPos(firstPos);
          const c2 = view.coordsAtPos(lastPos);
          const margin = 20;
          if (
            scRect.height > 0 &&
            c1 &&
            c2 &&
            c1.top >= scRect.top + margin &&
            c2.bottom <= scRect.bottom - margin
          ) {
            alreadyClearlyVisible = true;
          }
        }

        if (!alreadyClearlyVisible) {
          if (!isRef) {
            view.dispatch({
              effects: EditorView.scrollIntoView(firstPos, { y: "center" }),
            });
          }
          // Converge target line to exact viewport center after CM6 measures wrapped line heights
          // and any deferred syntax/wrapping layout settles — works uniformly across same-file and
          // cross-file jumps into 1,000-line wrapped C/H files.
          scheduleRecenter();
          if (typeof ResizeObserver !== "undefined") {
            settleObserver = new ResizeObserver(() => {
              if (userInteracted || viewRef.current !== view) {
                stopAutoCenter();
                return;
              }
              scheduleRecenter();
            });
            settleObserver.observe(view.contentDOM);
            settleObserver.observe(scroller);
          }
        }
      }

      runSemantics();
      return () => {
        scroller.removeEventListener("wheel", onUserScrollIntent);
        scroller.removeEventListener("pointerdown", onUserScrollIntent);
        scroller.removeEventListener("touchstart", onUserScrollIntent);
        scroller.removeEventListener("keydown", onUserScrollIntent);
        stopAutoCenter();
      };
    }, [
      ctxFullCode,
      ctxLang,
      ctxRelPath,
      ctxFocusKey,
      isVirtualMacroCtx,
      lineOffset,
      startDocLine,
      endDocLine,
      showFocusRow,
      currentCtx.location.kind,
      scrollMemoryRef,
      showRenderedMd,
    ]);

    // When displaying Markdown in Rendered mode, prepare KaTeX, apply persistent line/symbol focus
    // highlight, and center-scroll BEFORE paint (`useLayoutEffect`), then silently keep centered
    // only while async layout (KaTeX / CodeMirror / images) settles.
    useLayoutEffect(() => {
      if (!showRenderedMd) return;
      const host = pmHostRef.current;
      ctxCodeRef.current = host;
      void prepareMath(ctxFullCode);
      const focusSymbol =
        currentCtx.location.kind === "reference" || currentCtx.location.kind === "symbol"
          ? currentCtx.location.name
          : undefined;

      if (!showFocusRow && startDocLine <= 1) {
        pmEditorRef.current?.clearFocusHighlight();
        if (host) host.scrollTop = 0;
        return;
      }

      const shouldFlash = scrollMemoryRef.current.lastFlashedFocusKey !== ctxFocusKey;
      let userInteracted = false;
      let positionedOnce = false;
      let expectedScrollTop = host?.scrollTop ?? 0;
      let ro: ResizeObserver | null = null;

      const stopSettle = () => {
        userInteracted = true;
        ro?.disconnect();
        ro = null;
      };

      const recordProgrammaticScroll = () => {
        if (!host) return;
        expectedScrollTop = host.scrollTop;
        if (host.clientHeight > 0) positionedOnce = true;
      };

      // With `overflow-anchor: none`, async content growth above the target never mutates `scrollTop`
      // on its own, while every programmatic recenter synchronously updates `expectedScrollTop` before
      // the browser dispatches its async `scroll` event. Any other `scrollTop` shift (user scrollbar
      // drag, wheel, or external programmatic scroll) immediately yields control.
      const onExternalScroll = () => {
        if (!host || userInteracted) return;
        const maxScroll = Math.max(0, host.scrollHeight - host.clientHeight);
        const expectedClamped = Math.min(expectedScrollTop, maxScroll);
        if (Math.abs(host.scrollTop - expectedClamped) > 2) {
          stopSettle();
        }
      };

      host?.addEventListener("wheel", stopSettle, { passive: true });
      host?.addEventListener("pointerdown", stopSettle, { passive: true });
      host?.addEventListener("touchstart", stopSettle, { passive: true });
      host?.addEventListener("keydown", stopSettle, { passive: true });
      host?.addEventListener("scroll", onExternalScroll, { passive: true });

      const scrollTarget = (flash: boolean) => {
        pmEditorRef.current?.scrollToLine(startDocLine, {
          instant: true,
          flash,
          persistent: showFocusRow,
          symbol: focusSymbol,
          onScrolled: recordProgrammaticScroll,
          shouldContinue: () => !userInteracted,
        });
      };

      // Position synchronously before first paint (zero top-of-doc -> target-line jump!)
      scrollTarget(shouldFlash);

      // Observe host + ProseMirror content root so any async height expansion (Hex / Reg / Diagram /
      // WaveDrom / KaTeX / CodeMirror wrap / images) keeps the highlighted line dead-center until
      // the user or an external scroll moves the preview pane.
      let lastScrollHeight = host?.scrollHeight ?? 0;
      let lastClientHeight = host?.clientHeight ?? 0;
      if (host && typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(() => {
          if (userInteracted || !host || host.clientHeight === 0) return;
          const nextScrollHeight = host.scrollHeight;
          const nextClientHeight = host.clientHeight;
          if (
            !positionedOnce ||
            nextScrollHeight !== lastScrollHeight ||
            nextClientHeight !== lastClientHeight
          ) {
            lastScrollHeight = nextScrollHeight;
            lastClientHeight = nextClientHeight;
            scrollTarget(false);
          }
        });
        ro.observe(host);
        if (host.firstElementChild) {
          ro.observe(host.firstElementChild);
        }
        const pmRoot = host.querySelector(".ProseMirror");
        if (pmRoot) {
          ro.observe(pmRoot);
        }
      }

      return () => {
        host?.removeEventListener("wheel", stopSettle);
        host?.removeEventListener("pointerdown", stopSettle);
        host?.removeEventListener("touchstart", stopSettle);
        host?.removeEventListener("keydown", stopSettle);
        host?.removeEventListener("scroll", onExternalScroll);
        ro?.disconnect();
      };
    }, [
      showRenderedMd,
      ctxRelPath,
      ctxFocusKey,
      startDocLine,
      showFocusRow,
      currentCtx.location.kind,
      currentCtx.location.name,
      ctxFullCode,
      ctxCodeRef,
      scrollMemoryRef,
    ]);

    useEffect(() => {
      if (prevWrapCodeRef.current === wrapCode) return;
      prevWrapCodeRef.current = wrapCode;
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: wrapCompartment.current.reconfigure(wrapCode ? EditorView.lineWrapping : []),
      });
    }, [wrapCode]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: setF8HighlightsEffect.of(f8Highlights) });
    }, [f8Highlights]);

    useEffect(() => {
      runSemantics();
    }, [viewMode]);

    useEffect(() => {
      const container = crumbRef.current;
      const el = container?.querySelector<HTMLElement>(".emde-ctx-tab.is-current") ?? null;
      scrollElementHorizontalWithinContainer(el, container);
    }, [contextHistory.index, contextHistory.entries.length]);

    const hasMultipleTabs = contextHistory.entries.length > 1;
    useEffect(() => {
      const el = crumbRef.current;
      if (!el || !hasMultipleTabs) return;
      const onWheel = (ev: WheelEvent) => {
        if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
        if (el.scrollWidth > el.clientWidth) {
          el.scrollLeft += ev.deltaY;
          ev.preventDefault();
        }
      };
      el.addEventListener("wheel", onWheel, { passive: false });
      return () => {
        el.removeEventListener("wheel", onWheel);
      };
    }, [hasMultipleTabs]);

    const { pathDir, pathFile } = useMemo(() => {
      const norm = displayCtxRelPath.replace(/\\/g, "/");
      const slashIdx = norm.lastIndexOf("/");
      if (slashIdx <= 0) {
        return { pathDir: "", pathFile: norm };
      }
      return {
        pathDir: norm.slice(0, slashIdx),
        pathFile: norm.slice(slashIdx + 1),
      };
    }, [displayCtxRelPath]);

    const fullPathTitle =
      currentCtx.location.filePath && !currentCtx.location.filePath.startsWith("<")
        ? `${currentCtx.location.filePath}:${currentCtx.location.startLine}`
        : isVirtualMacroCtx
          ? displayCtxRelPath
          : `${displayCtxRelPath}:${currentCtx.location.startLine}`;

    const handleCopyHeaderPath = () => {
      const payload = isVirtualMacroCtx
        ? displayCtxRelPath
        : `${displayCtxRelPath}:${currentCtx.location.startLine}`;
      onCopyInline("ctx-path", payload);
    };

    // Lightweight 1-line inline syntax renderer solely for MacroBitCard's expanded expression
    const renderMacroExpr = (text: string) => {
      const tokens = tokenizeCodeLine(text, "c");
      const anchorSrc = isRealAnchorCtx ? ctxRelPath : undefined;
      const lookupCode = isVirtualMacroCtx ? "" : ctxFullCode;
      return tokens.map((tok, idx) => {
        const cls = syntaxKindToClass(tok.kind);
        if (tok.trackable) {
          return (
            <span
              key={idx}
              className={`emde-ctx-sym-link${cls ? ` ${cls}` : ""}`}
              onClick={(e) => {
                if (!isCtrlNavActive(e)) return;
                e.preventDefault();
                e.stopPropagation();
                onTrackSymbol(tok.text, lookupCode, anchorSrc ? { anchorSrc } : undefined);
              }}
            >
              {tok.text}
            </span>
          );
        }
        return cls ? (
          <span key={idx} className={cls}>
            {tok.text}
          </span>
        ) : (
          <React.Fragment key={idx}>{tok.text}</React.Fragment>
        );
      });
    };

    return (
      <div className="emde-ctx-panel-full" data-testid="context-window">
        <div className="emde-ctx-nav-bar">
          {contextHistory.entries.length > 1 && (
            <div className="emde-ctx-nav-btns">
              <button
                type="button"
                className="emde-text-btn"
                data-testid="ctx-back-btn"
                disabled={contextHistory.index <= 0}
                onClick={onContextBack}
                title="后退"
                aria-label="后退"
              >
                <ArrowLeft size={13} />
              </button>
              <button
                type="button"
                className="emde-text-btn"
                data-testid="ctx-forward-btn"
                disabled={contextHistory.index >= contextHistory.entries.length - 1}
                onClick={onContextForward}
                title="前进"
                aria-label="前进"
              >
                <ArrowRight size={13} />
              </button>
            </div>
          )}

          {contextHistory.entries.length > 1 ? (
            <>
              <div
                ref={crumbRef}
                className="emde-ctx-crumb"
                data-testid="ctx-breadcrumb"
                role="tablist"
                aria-label="源码上下文标签页"
              >
                {contextHistory.entries.map((c, i) => {
                  const active = i === contextHistory.index;
                  return (
                    <div
                      key={`${c.location.relPath}:${c.location.startLine}:${c.location.name}:${i}`}
                      className={`emde-ctx-tab ${active ? "is-current" : ""}`}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`emde-ctx-crumb-btn ${active ? "is-current" : ""}`}
                        onClick={() => onContextJumpIndex(i)}
                        onAuxClick={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            onCloseContextIndex(i);
                          }
                        }}
                        title={`${c.location.relPath} : L${c.location.startLine}`}
                      >
                        {c.location.name}
                      </button>
                      <button
                        type="button"
                        className="emde-ctx-tab-close"
                        data-testid="ctx-tab-close"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseContextIndex(i);
                        }}
                        title="关闭"
                        aria-label={`关闭 ${c.location.name}`}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                className="emde-ctx-tool-btn emde-ctx-clear-btn"
                data-testid="ctx-clear-others-btn"
                onClick={onClearContext}
                title="关闭其他标签"
                aria-label="关闭其他标签"
              >
                <ListX size={13} />
              </button>
            </>
          ) : (
            <div className="emde-ctx-head-left">
              <span className="emde-ctx-sym-title">{currentCtx.location.name}</span>
            </div>
          )}
        </div>

        {currentCtx.macroEval && (
          <MacroBitCard
            key={`${currentCtx.macroEval.name}:${currentCtx.macroEval.rawBody}:${currentCtx.macroEval.hexValue ?? currentCtx.macroEval.numericValue ?? ""}`}
            macroEval={currentCtx.macroEval}
            copiedKey={copiedKey}
            onCopyInline={onCopyInline}
            renderInteractiveLine={renderMacroExpr}
            onTearOff={({ activeValue, anchorBox, pointer }) => {
              hideCtrlHoverPeek();
              openFloatingBitCalculator({
                parsed: null,
                macroEval: currentCtx.macroEval!,
                definition: currentCtx.location,
                initialPinned: true,
                initialValueOverride: activeValue,
                rawCopyText: currentCtx.macroEval!.name,
                anchorBox,
                pointer,
              });
            }}
          />
        )}

        <div className="emde-ctx-source-card is-full">
          <div className="emde-ctx-source-meta">
            <span
              className={`emde-prop-kv-path emde-ctx-path-display ${copiedKey === "ctx-path" ? "is-copied" : ""}`}
              title={`${fullPathTitle}（点击复制）`}
              role="button"
              tabIndex={0}
              onClick={handleCopyHeaderPath}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleCopyHeaderPath();
                }
              }}
            >
              {isVirtualMacroCtx ? (
                <span className="emde-ctx-path-file">{displayCtxRelPath}</span>
              ) : (
                <>
                  {pathDir && (
                    <span className="emde-ctx-path-dir">
                      <bdi>{pathDir}</bdi>
                    </span>
                  )}
                  <span className="emde-ctx-path-tail">
                    {pathDir && <span className="emde-ctx-path-sep">/</span>}
                    <span className="emde-ctx-path-file">{pathFile}</span>
                    <span className="emde-ctx-path-line"> : L{currentCtx.location.startLine}</span>
                  </span>
                </>
              )}
            </span>
            <div className="emde-ctx-source-tools">
              {isMarkdownCtx ? (
                <div className="emde-ctx-mode-seg" role="group" aria-label="Markdown 视图模式">
                  <button
                    type="button"
                    className={`emde-ctx-mode-btn ${mdViewMode === "rendered" ? "active" : ""}`}
                    data-testid="ctx-md-mode-rendered"
                    aria-pressed={mdViewMode === "rendered"}
                    onClick={() => setMdViewMode("rendered")}
                  >
                    渲染
                  </button>
                  <button
                    type="button"
                    className={`emde-ctx-mode-btn ${mdViewMode === "source" ? "active" : ""}`}
                    data-testid="ctx-md-mode-source"
                    aria-pressed={mdViewMode === "source"}
                    onClick={() => setMdViewMode("source")}
                  >
                    源码
                  </button>
                </div>
              ) : (
                <span className="emde-prop-tag" data-testid="ctx-engine-tag">
                  {currentCtx.location.sourceEngine === "clangd" ? "clangd" : "TS"}
                </span>
              )}
              {!showRenderedMd && (
                <button
                  type="button"
                  className={`emde-ctx-tool-btn ${wrapCode ? "active" : ""}`}
                  data-testid="ctx-wrap-toggle"
                  onClick={() => setWrapCode((v) => !v)}
                  title="折行"
                  aria-label="切换自动折行"
                >
                  <WrapText size={13} />
                </button>
              )}
              <button
                type="button"
                className={`emde-ctx-tool-btn ${isExpandedWidth ? "active" : ""}`}
                data-testid="ctx-expand-toggle"
                onClick={onToggleExpandWidth}
                title={isExpandedWidth ? "还原" : "加宽"}
                aria-label="切换分屏宽度"
              >
                {isExpandedWidth ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </div>
          </div>
          {shouldRenderMdPreview && (
            <div
              ref={pmHostRef}
              className="emde-ctx-md-rendered"
              data-testid="ctx-md-rendered"
              style={showRenderedMd ? undefined : { display: "none" }}
            >
              <ProseMirrorEditor
                readOnly
                docKey={ctxRelPath}
                markdown={ctxFullCode}
                theme={theme}
                viewMode={viewMode}
                f8Highlights={f8Highlights}
                onToggleF8Term={onToggleF8Term}
                onClearAllF8={onClearAllF8}
                onOpenContextMenu={onOpenContextMenu}
                onOpenLightbox={onOpenLightbox}
                onOpenLink={onOpenLink}
                onOpenSymbolContext={onOpenSymbolContext}
                onFindReferences={onFindReferences}
                onTrackSymbol={handleTrackPreviewSymbol}
                editorRef={pmEditorRef}
              />
            </div>
          )}
          <div
            ref={hostRef}
            className={`emde-ctx-code emde-cm-host is-full ${wrapCode ? "is-wrapped" : ""}`}
            style={showRenderedMd ? { display: "none" } : undefined}
          />
        </div>
      </div>
    );
  }
);
