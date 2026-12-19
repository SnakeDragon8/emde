import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Maximize2,
  Minimize2,
  WrapText,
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
import { syntaxHighlighting } from "@codemirror/language";
import type { FindReferences } from "@/services/references";
import { fileLanguage, markdownPath } from "@/services/fileLanguage";
import type {
  ContextMenuAction,
  F8HighlightEntry,
  MacroEvalResult,
  SymbolLocation,
  ViewMode,
} from "@/types/emde";
import { pulseSelectionCopy, writeClipboardSafe } from "@/utils/copyFeedback";
import { CodeInteractions } from "@/codeblock/codeInteractions";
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
import {
  createTreeSitterExtension,
  emdeCodeTheme,
  emdeHighlightStyle,
  getFallbackCmLanguage,
} from "@/codeblock/treeSitterPlugin";
import {
  claimInteractionFocus,
  createSurfaceId,
  registerInteractionSurface,
} from "@/editor/interactionBus";
import { syntaxKindToClass, tokenizeCodeLine } from "@/utils/syntaxHighlight";
import { MacroBitCard } from "./MacroBitCard";
import type { ContextHistoryState, ContextScrollMemory, ContextWindowEntry } from "./types";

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

const isVirtualMacroRel = (rel: string) =>
  rel === "宏定义" || rel === "workspace / IDE -D" || rel === "编译参数 (-D)";
const isRealAnchorRel = (rel: string) =>
  Boolean(rel) && rel !== "当前代码块" && !isVirtualMacroRel(rel);

function buildLangExtension(lang: string, isVirtual: boolean) {
  if (isVirtual) {
    return [
      emdeCodeTheme,
      syntaxHighlighting(emdeHighlightStyle, { fallback: true }),
      ...getFallbackCmLanguage("c"),
    ];
  }
  if (lang === "markdown") {
    return [
      emdeCodeTheme,
      syntaxHighlighting(emdeHighlightStyle, { fallback: true }),
      ...getFallbackCmLanguage("markdown"),
    ];
  }
  return createTreeSitterExtension(lang);
}

interface ContextWindowPaneProps {
  currentCtx: ContextWindowEntry;
  contextHistory: ContextHistoryState;
  docKey: string;
  viewMode: ViewMode;
  f8Highlights: F8HighlightEntry[];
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
  onClearContext: () => void;
  onCopyInline: (key: string, val: string) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuAction[]) => void;
}

export const ContextWindowPane: React.FC<ContextWindowPaneProps> = React.memo(
  ({
    currentCtx,
    contextHistory,
    docKey,
    viewMode,
    f8Highlights,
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
    onClearContext,
    onCopyInline,
    onOpenContextMenu,
  }) => {
    const [wrapCode, setWrapCode] = useState<boolean>(true);
    const crumbRef = useRef<HTMLDivElement | null>(null);
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const langCompartment = useRef(new Compartment());
    const lineNumCompartment = useRef(new Compartment());
    const wrapCompartment = useRef(new Compartment());
    const mountedLangKeyRef = useRef<string>("");
    const mountedLineNumKeyRef = useRef<string>("");
    const semanticsSeqRef = useRef(0);

    const ctxRelPath = currentCtx.location.relPath;
    const isVirtualMacroCtx =
      isVirtualMacroRel(ctxRelPath) || currentCtx.location.startLine <= 0;
    const displayCtxRelPath =
      ctxRelPath === "workspace / IDE -D" ? "编译参数 (-D)" : ctxRelPath;
    const ctxStartLine = currentCtx.location.startLine;
    const firstLineNo = currentCtx.location.contextLines[0]?.lineNo ?? 1;
    const lineOffset = isVirtualMacroCtx ? 0 : Math.max(0, firstLineNo - 1);
    const ctxFocusKey = `${ctxRelPath}:${ctxStartLine}:${currentCtx.location.name}:${contextHistory.index}:${contextHistory.focusSeq ?? 0}`;
    const ctxFullCode = useMemo(
      () => currentCtx.location.contextLines.map((l) => l.text).join("\n"),
      [currentCtx]
    );
    const ctxLang = useMemo(() => {
      if (isVirtualMacroCtx || ctxRelPath === "当前代码块") return "c";
      if (markdownPath.test(ctxRelPath)) return "markdown";
      const detected = fileLanguage(ctxRelPath);
      return detected === "text" ? "c" : detected;
    }, [ctxRelPath, isVirtualMacroCtx]);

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
    stateRef.current = {
      docKey,
      viewMode,
      f8Highlights,
      wrapCode,
      ctxLang,
      ctxRelPath,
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

    const runSemantics = () => {
      const view = viewRef.current;
      if (!view) return;
      const seq = ++semanticsSeqRef.current;
      const cur = stateRef.current;
      const anchorSrc = isRealAnchorRel(cur.ctxRelPath) ? cur.ctxRelPath : null;
      const expectedCode = view.state.doc.toString();
      const isCurrent = () =>
        seq === semanticsSeqRef.current &&
        viewRef.current === view &&
        view.state.doc.toString() === expectedCode;
      void syncCodeSemantics(view, isCurrent, {
        language: cur.ctxLang,
        relPath: anchorSrc,
        anchorSrc,
        anchorStartLine: cur.firstLineNo,
        allowClangd: false,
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
            return isRealAnchorRel(s.ctxRelPath)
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
          langCompartment.current.of(buildLangExtension(cur.ctxLang, cur.isVirtualMacroCtx)),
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
      ctxCodeRef.current = view.scrollDOM as HTMLDivElement;
      interactions.attach(view);

      const onMenu = (ev: MouseEvent) => interactions.openMenu(ev);
      host.addEventListener("contextmenu", onMenu);

      const onScroll = () => {
        scrollMemoryRef.current.savedScrollTop = view.scrollDOM.scrollTop;
      };
      view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });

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
        view.scrollDOM.removeEventListener("scroll", onScroll);
        view.scrollDOM.removeEventListener("wheel", onWheel);
        interactions.destroy();
        if (ctxCodeRef.current === view.scrollDOM) {
          ctxCodeRef.current = null;
        }
        view.destroy();
        viewRef.current = null;
      };
    }, [ctxCodeRef, scrollMemoryRef]);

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
        effects.push(langCompartment.current.reconfigure(buildLangExtension(ctxLang, isVirtualMacroCtx)));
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
      const alreadyFlashed = mem.lastFlashedFocusKey === ctxFocusKey;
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

      let flashCommitRaf = 0;
      const scroller = view.scrollDOM;
      if (alreadyFlashed) {
        scroller.scrollTop = mem.savedScrollTop;
      } else {
        flashCommitRaf = requestAnimationFrame(() => {
          mem.lastFlashedFocusKey = ctxFocusKey;
        });
        const sameFile = mem.prevRelPath === ctxRelPath && ctxRelPath !== "";
        mem.prevRelPath = ctxRelPath;

        const clampedStart = Math.max(1, Math.min(startDocLine, view.state.doc.lines));
        const clampedEnd = Math.max(clampedStart, Math.min(endDocLine, view.state.doc.lines));
        const firstPos = view.state.doc.line(clampedStart).from;
        const lastPos = view.state.doc.line(clampedEnd).to;
        const firstBlock = view.lineBlockAt(firstPos);
        const lastBlock = view.lineBlockAt(lastPos);
        const blockTop = firstBlock.top;
        const blockBottom = lastBlock.bottom;
        const blockHeight = blockBottom - blockTop;
        const desiredTop = Math.max(
          0,
          blockHeight < scroller.clientHeight - 32
            ? blockTop - Math.max(24, (scroller.clientHeight - blockHeight) / 2)
            : blockTop - 20
        );

        if (currentCtx.location.kind === "reference") {
          view.dispatch({ selection: { anchor: firstPos } });
          view.contentDOM.focus({ preventScroll: true });
        }

        if (sameFile || currentCtx.location.kind === "reference") {
          const margin = 16;
          const alreadyVisible =
            blockTop >= scroller.scrollTop + margin &&
            blockBottom <= scroller.scrollTop + scroller.clientHeight - margin;
          if (alreadyVisible) {
            mem.savedScrollTop = scroller.scrollTop;
          } else {
            scroller.scrollTo({
              top: desiredTop,
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
                ? "auto"
                : "smooth",
            });
            mem.savedScrollTop = desiredTop;
          }
        } else {
          scroller.scrollTop = desiredTop;
          mem.savedScrollTop = desiredTop;
        }
      }

      runSemantics();
      return () => {
        if (flashCommitRaf) cancelAnimationFrame(flashCommitRaf);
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
    ]);

    useEffect(() => {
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
      const el = crumbRef.current?.querySelector<HTMLElement>(".emde-ctx-crumb-btn.is-current");
      el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [contextHistory.index, contextHistory.entries.length]);

    // Lightweight 1-line inline syntax renderer solely for MacroBitCard's expanded expression
    const renderMacroExpr = (text: string) => {
      const tokens = tokenizeCodeLine(text, "c");
      const anchorSrc = isRealAnchorRel(ctxRelPath) ? ctxRelPath : undefined;
      const lookupCode = isVirtualMacroCtx ? "" : ctxFullCode;
      return tokens.map((tok, idx) => {
        const cls = syntaxKindToClass(tok.kind);
        if (tok.trackable) {
          return (
            <span
              key={idx}
              className={`emde-ctx-sym-link${cls ? ` ${cls}` : ""}`}
              onClick={(e) => {
                if (!(e.ctrlKey || e.metaKey)) return;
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
            <div ref={crumbRef} className="emde-ctx-crumb" data-testid="ctx-breadcrumb">
              {contextHistory.entries.map((c, i) => (
                <React.Fragment
                  key={`${c.location.relPath}:${c.location.startLine}:${c.location.name}:${i}`}
                >
                  {i > 0 && <span className="emde-src-sep">›</span>}
                  <button
                    type="button"
                    className={`emde-ctx-crumb-btn ${i === contextHistory.index ? "is-current" : ""}`}
                    onClick={() => onContextJumpIndex(i)}
                    title={`${c.location.relPath} : L${c.location.startLine}`}
                  >
                    {c.location.name}
                  </button>
                </React.Fragment>
              ))}
            </div>
          ) : (
            <div className="emde-ctx-head-left">
              <span className="emde-ctx-sym-title">{currentCtx.location.name}</span>
            </div>
          )}
        </div>

        {currentCtx.macroEval && (
          <MacroBitCard
            key={`${currentCtx.macroEval.name}:${currentCtx.macroEval.rawBody}:${currentCtx.macroEval.numericValue ?? ""}`}
            macroEval={currentCtx.macroEval}
            definition={currentCtx.location}
            copiedKey={copiedKey}
            onCopyInline={onCopyInline}
            renderInteractiveLine={renderMacroExpr}
          />
        )}

        <div className="emde-ctx-source-card is-full">
          <div className="emde-ctx-source-meta">
            <span className="emde-prop-kv-path" title={displayCtxRelPath}>
              {isVirtualMacroCtx
                ? displayCtxRelPath
                : `${displayCtxRelPath} : L${currentCtx.location.startLine}`}
            </span>
            <div className="emde-ctx-source-tools">
              <span className="emde-prop-tag" data-testid="ctx-engine-tag">
                {currentCtx.location.sourceEngine === "clangd" ? "clangd" : "TS"}
              </span>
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
          <div
            ref={hostRef}
            className={`emde-ctx-code emde-cm-host is-full ${wrapCode ? "is-wrapped" : ""}`}
          />
        </div>
      </div>
    );
  }
);
