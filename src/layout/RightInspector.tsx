import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import { References } from "./References";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import { isRealFileOrigin } from "@/utils/symbolOrigin";
import { ProofreadPane } from "./inspector/ProofreadPane";
import { ContextWindowPane } from "./inspector/ContextWindowPane";
import { StructLayoutPane } from "./inspector/StructLayoutPane";
import {
  getSelectionInspector,
  resolveInspectorView,
  type InspectorCallbacks,
  type InspectorShellProps,
  type InspectorWorkbenchData,
} from "./inspector/panelRegistry";
import {
  buildContextFocusKey,
  type ContextHistoryState,
  type ContextScrollMemory,
  type ContextWindowEntry,
  type RightPanelTab,
} from "./inspector/types";

export type {
  ContextWindowEntry,
  ContextHistoryState,
  RightPanelTab,
  InspectorShellProps,
  InspectorWorkbenchData,
  InspectorCallbacks,
};

interface RightInspectorProps {
  shell: InspectorShellProps;
  workbench: InspectorWorkbenchData;
  callbacks: InspectorCallbacks;
}

export const RightInspector: React.FC<RightInspectorProps> = React.memo(
  ({ shell, workbench, callbacks }) => {
    const {
      open,
      width,
      isExpandedWidth,
      docKey,
      theme,
      viewMode,
      f8Highlights,
      activeTab,
      selection,
    } = shell;
    const {
      proofreadIssues,
      references,
      contextHistory,
      structLayouts,
      structSourceLabel = "",
      focusedStructTarget = null,
      activeAbi,
    } = workbench;

    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [selectedStructName, setSelectedStructName] = useState<string>("");
    const [clearedFocusField, setClearedFocusField] = useState<boolean>(false);
    const copiedTimerRef = useRef<number | null>(null);
    const ctxCodeRef = useRef<HTMLDivElement | null>(null);
    const userPickedStructRef = useRef<string | null>(null);
    const scrollMemoryRef = useRef<ContextScrollMemory>({
      tabReturnScroll: null,
      lastFlashedFocusKey: "",
      prevRelPath: "",
    });

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
          copiedTimerRef.current = null;
        }
      };
    }, []);

    const currentCtx =
      contextHistory.index >= 0 && contextHistory.index < contextHistory.entries.length
        ? contextHistory.entries[contextHistory.index]
        : null;
    const ctxRelPath = currentCtx?.location.relPath ?? "";
    const ctxFullCode = currentCtx
      ? currentCtx.location.contextLines.map((l) => l.text).join("\n")
      : "";

    const resolved = resolveInspectorView({
      viewMode,
      activeTab,
      hasContext: Boolean(currentCtx),
      hasStruct: structLayouts.length > 0,
      hasReferences: Boolean(references),
      proofreadCount: proofreadIssues.length,
      selection,
    });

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
      viewMode !== "write" &&
      open &&
      resolved.mode === "tab" &&
      resolved.tab === "context" &&
      Boolean(currentCtx);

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
      if (nextTab === "context" && resolved.mode === "tab" && resolved.tab === "struct") {
        const picked = userPickedStructRef.current;
        userPickedStructRef.current = null;
        const curCtxStruct = currentCtx?.location.name.split(".")[0] ?? "";
        if (picked && currentCtx && picked !== curCtxStruct) {
          const anchorSrc =
            isRealFileOrigin(currentCtx.location.origin) && ctxRelPath ? ctxRelPath : undefined;
          callbacks.onChangeTab("context");
          callbacks.onTrackSymbol(picked, ctxFullCode, anchorSrc ? { anchorSrc } : undefined);
          return;
        }
      } else if (nextTab !== "context" && resolved.mode === "tab" && resolved.tab === "context") {
        if (ctxCodeRef.current && currentCtxFocusKey) {
          scrollMemoryRef.current.tabReturnScroll = {
            focusKey: currentCtxFocusKey,
            scrollTop: ctxCodeRef.current.scrollTop,
          };
        }
      }
      callbacks.onChangeTab(nextTab);
    };

    const handleCopyInline = (key: string, val: string) => {
      writeClipboardSafe(val);
      setCopiedKey(key);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 900);
    };

    const showTabBar = resolved.mode !== "proofread" && resolved.visibleTabs.length > 1;
    const isFullCodeBody =
      (resolved.mode === "tab" && resolved.tab === "context") ||
      (resolved.mode === "selection" && (resolved.kind === "pdf" || resolved.kind === "eda"));

    const renderBody = (): React.ReactNode => {
      if (resolved.mode === "proofread") {
        return (
          <ProofreadPane
            issues={proofreadIssues}
            onJumpIssueLine={callbacks.onJumpIssueLine}
          />
        );
      }
      if (resolved.mode === "tab") {
        if (resolved.tab === "references" && references) {
          return <References results={references} onOpen={callbacks.onOpenReference} />;
        }
        if (resolved.tab === "context" && currentCtx) {
          return (
            <ContextWindowPane
              currentCtx={currentCtx}
              contextHistory={contextHistory}
              docKey={docKey}
              theme={theme}
              viewMode={viewMode}
              f8Highlights={f8Highlights}
              onOpenLightbox={callbacks.onOpenLightbox}
              onOpenLink={callbacks.onOpenLink}
              isExpandedWidth={isExpandedWidth}
              copiedKey={copiedKey}
              scrollMemoryRef={scrollMemoryRef}
              ctxCodeRef={ctxCodeRef}
              onToggleExpandWidth={callbacks.onToggleExpandWidth}
              onTrackSymbol={callbacks.onTrackSymbol}
              onOpenSymbolContext={callbacks.onOpenSymbolContext}
              onFindReferences={callbacks.onFindReferences}
              onToggleF8Term={callbacks.onToggleF8Term}
              onClearAllF8={callbacks.onClearAllF8}
              onContextBack={callbacks.onContextBack}
              onContextForward={callbacks.onContextForward}
              onContextJumpIndex={callbacks.onContextJumpIndex}
              onCloseContextIndex={callbacks.onCloseContextIndex}
              onClearContext={callbacks.onClearContext}
              onCopyInline={handleCopyInline}
              onOpenContextMenu={callbacks.onOpenContextMenu}
            />
          );
        }
        if (resolved.tab === "struct" && structLayouts.length > 0) {
          return (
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
              onChangeAbi={callbacks.onChangeAbi}
              onCopyInline={handleCopyInline}
              onOpenContextMenu={callbacks.onOpenContextMenu}
            />
          );
        }
      }
      if (resolved.mode === "selection") {
        const entry = getSelectionInspector(selection.kind);
        if (entry) {
          return entry.render(selection as never, { shell, callbacks });
        }
      }
      return <div className="emde-empty-minimal">—</div>;
    };

    return (
      <aside
        className="emde-right-inspector"
        data-testid="right-inspector"
        style={{ width: `${width}px` }}
      >
        <div className="emde-inspector-header">
          {showTabBar ? (
            <div className="emde-inspector-tabs" role="tablist" aria-label="工程分屏切换">
              {resolved.visibleTabs.map((tab) => {
                const isActive =
                  (resolved.mode === "tab" && resolved.tab === tab.id) ||
                  (resolved.mode === "selection" && tab.id === "inspector");
                const tabLabel =
                  tab.id === "inspector"
                    ? getSelectionInspector(selection.kind)?.title ?? tab.label
                    : tab.label;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`emde-inspector-tab ${isActive ? "active" : ""}`}
                    onClick={() => handleSwitchInspectorTab(tab.id)}
                  >
                    {tab.renderIcon()}
                    <span>{tabLabel}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <span className="emde-inspector-title">{resolved.title}</span>
          )}
          <div className="emde-inspector-actions">
            {resolved.mode === "proofread" && (
              <button
                type="button"
                className="emde-icon-btn"
                onClick={callbacks.onRefreshProofread}
                title="重新扫描"
              >
                <RefreshCw size={13.5} />
              </button>
            )}
            <button
              type="button"
              className="emde-icon-btn"
              onClick={callbacks.onClose}
              title="收起"
              aria-label="收起工程分屏"
            >
              <X size={13.5} />
            </button>
          </div>
        </div>

        <div className={`emde-inspector-body ${isFullCodeBody ? "is-full-code" : ""}`}>
          {renderBody()}
        </div>
      </aside>
    );
  }
);
