import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Code2, Layers, RefreshCw, Waypoints, X } from "lucide-react";
import type {
  FindReferences,
  ReferenceHit,
  ReferenceResults,
} from "@/services/references";
import { References } from "./References";
import type {
  AbiSpec,
  ContextMenuEntry,
  F8HighlightEntry,
  InspectorSelection,
  MacroEvalResult,
  ProofreadIssue,
  StructLayout,
  SymbolLocation,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import { isRealFileOrigin } from "@/utils/symbolOrigin";
import { ProofreadPane } from "./inspector/ProofreadPane";
import { ContextWindowPane } from "./inspector/ContextWindowPane";
import { StructLayoutPane } from "./inspector/StructLayoutPane";
import {
  buildContextFocusKey,
  type ContextHistoryState,
  type ContextScrollMemory,
  type ContextWindowEntry,
  type RightPanelTab,
} from "./inspector/types";

export type { ContextWindowEntry, ContextHistoryState, RightPanelTab };

interface RightInspectorProps {
  open: boolean;
  width: number;
  isExpandedWidth: boolean;
  onToggleExpandWidth: () => void;
  docKey: string;
  theme: ThemeMode;
  viewMode: ViewMode;
  f8Highlights: F8HighlightEntry[];
  onOpenLightbox?: (
    src: string,
    alt: string,
    rawSrc?: string,
    adaptKey?: string,
    asciiDiagram?: { code: string; title?: string }
  ) => void;
  onOpenLink?: (href: string) => void;
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  activeTab: RightPanelTab;
  onChangeTab: (tab: RightPanelTab) => void;
  selection: InspectorSelection;
  proofreadIssues: ProofreadIssue[];
  references: ReferenceResults | null;
  onFindReferences: FindReferences;
  onOpenReference: (hit: ReferenceHit) => void;
  contextHistory: ContextHistoryState;
  structLayouts: StructLayout[];
  structSourceLabel?: string;
  focusedStructTarget?: { structName: string; fieldName?: string } | null;
  activeAbi: AbiSpec;
  onChangeAbi: (abi: AbiSpec) => void;
  onTrackSymbol: (
    symbolName: string,
    contextCode?: string,
    origin?: { anchorSrc?: string; line?: number; col?: number }
  ) => void;
  onOpenSymbolContext: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onContextBack: () => void;
  onContextForward: () => void;
  onContextJumpIndex: (idx: number) => void;
  onClearContext: () => void;
  onRefreshProofread: () => void;
  onJumpIssueLine: (line: number) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onClose: () => void;
}

export const RightInspector: React.FC<RightInspectorProps> = React.memo(
  ({
    open,
    width,
    isExpandedWidth,
    onToggleExpandWidth,
    docKey,
    theme,
    viewMode,
    f8Highlights,
    onOpenLightbox,
    onOpenLink,
    onToggleF8Term,
    onClearAllF8,
    activeTab,
    onChangeTab,
    selection,
    proofreadIssues,
    references,
    onFindReferences,
    onOpenReference,
    contextHistory,
    structLayouts,
    structSourceLabel = "",
    focusedStructTarget = null,
    activeAbi,
    onChangeAbi,
    onTrackSymbol,
    onOpenSymbolContext,
    onContextBack,
    onContextForward,
    onContextJumpIndex,
    onClearContext,
    onRefreshProofread,
    onJumpIssueLine,
    onOpenContextMenu,
    onClose,
  }) => {
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [selectedStructName, setSelectedStructName] = useState<string>("");
    const [clearedFocusField, setClearedFocusField] = useState<boolean>(false);
    const ctxCodeRef = useRef<HTMLDivElement | null>(null);
    const userPickedStructRef = useRef<string | null>(null);
    const scrollMemoryRef = useRef<ContextScrollMemory>({
      savedScrollTop: 0,
      lastFlashedFocusKey: "",
      prevRelPath: "",
    });

    const currentCtx =
      contextHistory.index >= 0 && contextHistory.index < contextHistory.entries.length
        ? contextHistory.entries[contextHistory.index]
        : null;
    const ctxRelPath = currentCtx?.location.relPath ?? "";
    const ctxFullCode = currentCtx
      ? currentCtx.location.contextLines.map((l) => l.text).join("\n")
      : "";

    const showProofread = viewMode === "proofread";
    const hasContext = Boolean(currentCtx);
    const hasStruct = structLayouts.length > 0;
    const hasTabs = Number(hasContext) + Number(hasStruct) + Number(!!references) > 1;
    const effectiveView =
      references && (activeTab === "references" || (!hasContext && !hasStruct))
        ? "references"
        : activeTab === "struct" && hasStruct
        ? "struct"
        : hasContext
        ? "context"
        : hasStruct
        ? "struct"
        : selection.kind === "diagram"
        ? "diagram"
        : "empty";

    // Auto-select focused struct when navigating from Context Window or switching struct source
    useEffect(() => {
      setClearedFocusField(false);
      userPickedStructRef.current = null;
      if (structLayouts.length === 0) {
        setSelectedStructName("");
        return;
      }
      if (
        focusedStructTarget?.structName &&
        structLayouts.some((s) => s.name === focusedStructTarget.structName)
      ) {
        setSelectedStructName(focusedStructTarget.structName);
        return;
      }
      setSelectedStructName((prev) =>
        prev && structLayouts.some((s) => s.name === prev) ? prev : structLayouts[0].name
      );
    }, [structLayouts, focusedStructTarget?.structName, focusedStructTarget?.fieldName]);

    const prevShownCtxKeyRef = useRef<string>("");
    const currentCtxFocusKey = currentCtx
      ? buildContextFocusKey(currentCtx, contextHistory.index, contextHistory.focusSeq)
      : "";
    const isShowingContext =
      viewMode !== "write" && open && !showProofread && effectiveView === "context" && Boolean(currentCtx);

    // Record a focus key as already-flashed only when actually leaving that context view,
    // avoiding StrictMode double-effect / rAF races on initial mount.
    useLayoutEffect(() => {
      const prev = prevShownCtxKeyRef.current;
      const next = isShowingContext ? currentCtxFocusKey : "";
      if (prev && prev !== next) {
        scrollMemoryRef.current.lastFlashedFocusKey = prev;
      }
      prevShownCtxKeyRef.current = next;
    }, [isShowingContext, currentCtxFocusKey]);

    if (viewMode === "write" || !open) return null;

    const handleSelectStruct = (name: string) => {
      setSelectedStructName(name);
      setClearedFocusField(false);
      userPickedStructRef.current = name;
    };

    const handleSwitchInspectorTab = (nextTab: RightPanelTab) => {
      if (nextTab === "context" && effectiveView === "struct") {
        const picked = userPickedStructRef.current;
        userPickedStructRef.current = null;
        const curCtxStruct = currentCtx?.location.name.split(".")[0] ?? "";
        if (picked && currentCtx && picked !== curCtxStruct) {
          const anchorSrc =
            isRealFileOrigin(currentCtx.location.origin) && ctxRelPath ? ctxRelPath : undefined;
          onChangeTab("context");
          onTrackSymbol(picked, ctxFullCode, anchorSrc ? { anchorSrc } : undefined);
          return;
        }
      } else if (nextTab === "struct" && effectiveView === "context") {
        if (ctxCodeRef.current) {
          scrollMemoryRef.current.savedScrollTop = ctxCodeRef.current.scrollTop;
        }
      }
      onChangeTab(nextTab);
    };

    const handleCopyInline = (key: string, val: string) => {
      writeClipboardSafe(val);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 900);
    };

    const headerTitle = showProofread
      ? `校对${proofreadIssues.length > 0 ? ` · ${proofreadIssues.length}` : ""}`
      : effectiveView === "references"
      ? "引用"
      : effectiveView === "context"
      ? "源码上下文"
      : effectiveView === "struct"
      ? "结构体布局"
      : effectiveView === "diagram"
      ? "侧车源码"
      : "工程分屏";

    const isFullCodeBody = !showProofread && effectiveView === "context";

    return (
      <aside
        className="emde-right-inspector"
        data-testid="right-inspector"
        style={{ width: `${width}px` }}
      >
        <div className="emde-inspector-header">
          {!showProofread && hasTabs ? (
            <div className="emde-inspector-tabs" role="tablist" aria-label="工程分屏切换">
              {hasContext && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveView === "context"}
                  className={`emde-inspector-tab ${effectiveView === "context" ? "active" : ""}`}
                  onClick={() => handleSwitchInspectorTab("context")}
                >
                  <Code2 size={13} />
                  <span>源码上下文</span>
                </button>
              )}
              {hasStruct && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveView === "struct"}
                  className={`emde-inspector-tab ${effectiveView === "struct" ? "active" : ""}`}
                  onClick={() => handleSwitchInspectorTab("struct")}
                >
                  <Layers size={13} />
                  <span>结构体布局</span>
                </button>
              )}
              {references && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveView === "references"}
                  className={`emde-inspector-tab ${effectiveView === "references" ? "active" : ""}`}
                  onClick={() => handleSwitchInspectorTab("references")}
                >
                  <Waypoints size={13} />
                  <span>引用</span>
                </button>
              )}
            </div>
          ) : (
            <span className="emde-inspector-title">{headerTitle}</span>
          )}
          <div className="emde-inspector-actions">
            {showProofread && (
              <button
                type="button"
                className="emde-icon-btn"
                onClick={onRefreshProofread}
                title="重新扫描"
              >
                <RefreshCw size={13.5} />
              </button>
            )}
            <button
              type="button"
              className="emde-icon-btn"
              onClick={onClose}
              title="收起"
              aria-label="收起工程分屏"
            >
              <X size={13.5} />
            </button>
          </div>
        </div>

        <div className={`emde-inspector-body ${isFullCodeBody ? "is-full-code" : ""}`}>
          {showProofread ? (
            <ProofreadPane issues={proofreadIssues} onJumpIssueLine={onJumpIssueLine} />
          ) : effectiveView === "references" && references ? (
            <References results={references} onOpen={onOpenReference} />
          ) : effectiveView === "context" && currentCtx ? (
            <ContextWindowPane
              currentCtx={currentCtx}
              contextHistory={contextHistory}
              docKey={docKey}
              theme={theme}
              viewMode={viewMode}
              f8Highlights={f8Highlights}
              onOpenLightbox={onOpenLightbox}
              onOpenLink={onOpenLink}
              isExpandedWidth={isExpandedWidth}
              copiedKey={copiedKey}
              scrollMemoryRef={scrollMemoryRef}
              ctxCodeRef={ctxCodeRef}
              onToggleExpandWidth={onToggleExpandWidth}
              onTrackSymbol={onTrackSymbol}
              onOpenSymbolContext={onOpenSymbolContext}
              onFindReferences={onFindReferences}
              onToggleF8Term={onToggleF8Term}
              onClearAllF8={onClearAllF8}
              onContextBack={onContextBack}
              onContextForward={onContextForward}
              onContextJumpIndex={onContextJumpIndex}
              onClearContext={onClearContext}
              onCopyInline={handleCopyInline}
              onOpenContextMenu={onOpenContextMenu}
            />
          ) : effectiveView === "struct" && hasStruct ? (
            <StructLayoutPane
              structLayouts={structLayouts}
              structSourceLabel={structSourceLabel}
              selectedStructName={selectedStructName}
              focusedStructTarget={focusedStructTarget}
              clearedFocusField={clearedFocusField}
              activeAbi={activeAbi}
              copiedKey={copiedKey}
              onSelectStruct={handleSelectStruct}
              onClearFocusField={() => setClearedFocusField(true)}
              onChangeAbi={onChangeAbi}
              onCopyInline={handleCopyInline}
              onOpenContextMenu={onOpenContextMenu}
            />
          ) : effectiveView === "diagram" && selection.kind === "diagram" ? (
            <div className="emde-prop-group">
              <div className="emde-prop-section no-top">
                <div className="emde-prop-kv-card">
                  <div className="emde-prop-kv-path" title={selection.emdeFile}>
                    {selection.emdeFile}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="emde-empty-minimal">—</div>
          )}
        </div>
      </aside>
    );
  }
);
