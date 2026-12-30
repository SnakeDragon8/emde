import { fileLanguage } from "@/services/fileLanguage";
import { isCLikeLang, isSymbolNavigableLang } from "@/codeblock/treeSitterPlugin";
import { isAsmLocalLabel, isLinkerPath } from "@/utils/asmLdShared";
import { parseSourceAnchorMeta } from "@/utils/anchorComment";
import {
  buildFallbackMacroLocation,
  formatSymbolOriginLabel,
  isRealFileOrigin,
  isSnippetOrDocumentOrigin,
} from "@/utils/symbolOrigin";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  identifierAt,
  markdownPath,
  type FindReferences,
  type ReferenceHit,
  type ReferenceQuery,
  type ReferenceResults,
} from "@/services/references";
import { bridge } from "@/services/bridge";
import type { ContextHistoryState, RightPanelTab } from "@/layout/RightInspector";
import type {
  AbiSpec,
  ClangdStatus,
  InspectorSelection,
  MacroEvalResult,
  OpenTab,
  StructLayout,
  SymbolLocation,
  SymbolSummary,
  ToastItem,
  ViewMode,
} from "@/types/emde";

interface UseSymbolInspectorOptions {
  viewMode: ViewMode;
  rightSidebarOpen: boolean;
  selection: InspectorSelection;
  sourceFile: OpenTab | null;
  setSelection: React.Dispatch<React.SetStateAction<InspectorSelection>>;
  rightPanelTab: RightPanelTab;
  engineStatus: ClangdStatus | null;
  tabsRef: React.MutableRefObject<OpenTab[]>;
  setViewMode: (mode: ViewMode) => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setRightSidebarOpen: (open: boolean) => void;
  onChangeViewMode: (mode: ViewMode) => void;
  refreshEngineStatus: () => Promise<void>;
  pushToast: (
    message: string,
    opts?: { tone?: ToastItem["tone"]; actionLabel?: string; onAction?: () => void }
  ) => void;
}

export function useSymbolInspector(opts: UseSymbolInspectorOptions) {
  const {
    viewMode,
    rightSidebarOpen,
    selection,
    sourceFile,
    setSelection,
    rightPanelTab,
    engineStatus,
    tabsRef,
    setViewMode,
    setRightPanelTab,
    setRightSidebarOpen,
    onChangeViewMode,
    refreshEngineStatus,
    pushToast,
  } = opts;

  const [references, setReferences] = useState<ReferenceResults | null>(null);
  const referencesRef = useRef<ReferenceResults | null>(null);
  const rightPanelTabRef = useRef<RightPanelTab>(rightPanelTab);
  const selectionRef = useRef<InspectorSelection>(selection);
  useLayoutEffect(() => {
    referencesRef.current = references;
    rightPanelTabRef.current = rightPanelTab;
    selectionRef.current = selection;
  }, [references, rightPanelTab, selection]);
  const referenceRequest = useRef(0);
  const openReferenceRequest = useRef(0);
  const contextRefSyncTimerRef = useRef<number | null>(null);

  const [contextHistory, setContextHistory] = useState<ContextHistoryState>({
    entries: [],
    index: -1,
  });
  const [structLayouts, setStructLayouts] = useState<StructLayout[]>([]);
  const [structSourceLabel, setStructSourceLabel] = useState<string>("");
  const [structSourcePref, setStructSourcePref] = useState<"selection" | "context">("selection");
  const [activeAbi, setActiveAbi] = useState<AbiSpec>({
    pointerBits: 32,
    endian: "little",
    pack: null,
  });

  const currentCtxEntry =
    contextHistory.index >= 0 && contextHistory.index < contextHistory.entries.length
      ? contextHistory.entries[contextHistory.index]
      : null;

  const ctxCodeForStruct = useMemo(() => {
    if (!currentCtxEntry) return null;
    const { origin, relPath } = currentCtxEntry.location;
    const isCLikePath =
      isSnippetOrDocumentOrigin(origin) || /\.(c|h|cpp|hpp|cc|hh|cxx)$/i.test(relPath);
    if (!isCLikePath) return null;
    const joined = currentCtxEntry.location.contextLines.map((l) => l.text).join("\n");
    return joined.includes("struct") ? joined : null;
  }, [currentCtxEntry]);

  const ctxFocusTarget = useMemo<{ structName: string; fieldName?: string } | null>(() => {
    if (!currentCtxEntry) return null;
    const parts = currentCtxEntry.location.name.split(".");
    return parts[0] ? { structName: parts[0], fieldName: parts[1] } : null;
  }, [currentCtxEntry]);

  useEffect(() => {
    if (sourceFile) setStructSourcePref("selection");
  }, [sourceFile?.relPath]);

  // Compute C struct memory layouts from BOTH the selected Markdown C/C++ code block
  // AND the active Right Context Window file (skipped when right sidebar is collapsed)
  useEffect(() => {
    if (viewMode === "write" || !rightSidebarOpen) {
      setStructLayouts([]);
      setStructSourceLabel("");
      return;
    }
    const selAnchorFile =
      selection.kind === "code" && selection.sourceAnchor
        ? parseSourceAnchorMeta(selection.sourceAnchor)?.src || ""
        : "";
    const language = sourceFile && fileLanguage(sourceFile.relPath);
    const selCode = sourceFile
      ? language && isCLikeLang(language) && sourceFile.content.includes("struct")
        ? { code: sourceFile.content, language, label: sourceFile.relPath }
        : null
      : selection.kind === "code" &&
      isCLikeLang(selection.language) &&
      selection.code.includes("struct")
        ? {
            code: selection.code,
            language: selection.language,
            fromContext: false,
            label: selAnchorFile || "当前代码块",
          }
        : null;
    const ctxSource = ctxCodeForStruct
      ? {
          code: ctxCodeForStruct,
          language: "c",
          fromContext: true,
          label: currentCtxEntry
            ? formatSymbolOriginLabel(currentCtxEntry.location.origin, currentCtxEntry.location.relPath)
            : "当前代码块",
        }
      : null;
    const chosen =
      structSourcePref === "context" ? (ctxSource ?? selCode) : (selCode ?? ctxSource);

    if (!chosen) {
      setStructLayouts([]);
      setStructSourceLabel("");
      return;
    }
    let cancelled = false;
    const analyze = () => bridge
      .analyzeCodeSemantics({
        code: chosen.code,
        language: chosen.language,
        relPath: sourceFile && chosen === selCode ? sourceFile.relPath : undefined,
        anchorSrc:
          chosen === selCode && selAnchorFile
            ? selAnchorFile
            : chosen === ctxSource && currentCtxEntry && isRealFileOrigin(currentCtxEntry.location.origin)
              ? currentCtxEntry.location.relPath
              : undefined,
        abi: activeAbi,
        allowClangd: false,
      }, () => !cancelled)
      .then((res) => {
        if (cancelled) return;
        const layouts = res.structLayouts;
        setStructLayouts(layouts);
        setStructSourceLabel(layouts.length > 0 ? chosen.label : "");
      })
      .catch(() => {
        if (!cancelled) {
          setStructLayouts([]);
          setStructSourceLabel("");
        }
      });
    const timer = window.setTimeout(analyze, sourceFile ? 100 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    selection,
    sourceFile,
    ctxCodeForStruct,
    currentCtxEntry?.location.relPath,
    structSourcePref,
    activeAbi,
    viewMode,
    rightSidebarOpen,
  ]);

  const handleOpenSymbolContext = useCallback(
    (location: SymbolLocation, macroEval: MacroEvalResult | null) => {
      setRightPanelTab("context");
      setRightSidebarOpen(true);
      if (viewMode === "write") setViewMode("read");
      if (location.sourceEngine === "clangd" || engineStatus?.mode !== "clangd") {
        void refreshEngineStatus();
      }
      if (location.contextLines.some((l) => l.text.includes("struct"))) {
        setStructSourcePref("context");
      }
      setContextHistory((prev) => {
        const nextSeq = (prev.focusSeq ?? 0) + 1;
        const cur = prev.index >= 0 ? prev.entries[prev.index] : null;
        // 1. Deduplicate exact match across all open context tabs -> activate & refresh in-place
        if (location.kind !== "reference") {
          const exactIdx = prev.entries.findIndex(
            (e) =>
              e.location.kind !== "reference" &&
              e.location.name === location.name &&
              e.location.relPath === location.relPath &&
              e.location.startLine === location.startLine
          );
          if (exactIdx >= 0) {
            const nextEntries = prev.entries.slice();
            nextEntries[exactIdx] = { location, macroEval };
            return { entries: nextEntries, index: exactIdx, focusSeq: nextSeq };
          }
        }
        const SAME_SCREEN_LINE_THRESHOLD = 25;
        if (
          cur &&
          location.kind !== "reference" &&
          cur.location.kind !== "reference" &&
          cur.location.relPath === location.relPath &&
          Math.abs(cur.location.startLine - location.startLine) < SAME_SCREEN_LINE_THRESHOLD
        ) {
          const nextEntries = prev.entries.slice();
          nextEntries[prev.index] = { location, macroEval };
          return { entries: nextEntries, index: prev.index, focusSeq: nextSeq };
        }
        if (
          prev.index > 0 &&
          location.kind !== "reference" &&
          prev.entries[prev.index - 1].location.kind !== "reference" &&
          prev.entries[prev.index - 1].location.relPath === location.relPath &&
          Math.abs(prev.entries[prev.index - 1].location.startLine - location.startLine) <
            SAME_SCREEN_LINE_THRESHOLD
        ) {
          const nextEntries = prev.entries.slice();
          nextEntries[prev.index - 1] = { location, macroEval };
          return { entries: nextEntries, index: prev.index - 1, focusSeq: nextSeq };
        }
        const nextEntries = [...prev.entries, { location, macroEval }].slice(-16);
        return { entries: nextEntries, index: nextEntries.length - 1, focusSeq: nextSeq };
      });
    },
    [viewMode, engineStatus?.mode, refreshEngineStatus, setRightPanelTab, setRightSidebarOpen, setViewMode]
  );

  const extractContextReferenceQuery = useCallback(
    (location: SymbolLocation): ReferenceQuery | null => {
      if (
        (location.kind === "region" && !isLinkerPath(location.relPath)) ||
        location.kind === "lines" ||
        location.kind === "header"
      ) {
        return null;
      }
      const rawName = location.name.startsWith(".L")
        ? location.name.trim()
        : location.name.includes(".")
        ? location.name.split(".").pop()?.trim() || ""
        : location.name.trim();
      const id = isAsmLocalLabel(rawName) ? { symbol: rawName, start: 0 } : identifierAt(rawName, 0);
      if (!id || id.symbol !== rawName) return null;

      const relPath = location.relPath;
      const isRealCodeFile =
        isRealFileOrigin(location.origin) &&
        Boolean(relPath) &&
        relPath.includes(".") &&
        !markdownPath.test(relPath);

      let origin: ReferenceQuery["origin"];
      if (isRealCodeFile) {
        const escaped = rawName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const symRe = isAsmLocalLabel(rawName)
          ? new RegExp(`(?<![A-Za-z0-9_.%])${escaped}(?![A-Za-z0-9_.$])`)
          : new RegExp(`\\b${escaped}\\b`);
        const candidates = location.contextLines.filter(
          (ln) => ln.lineNo >= location.startLine && ln.lineNo <= location.endLine
        );
        for (const ln of candidates) {
          const m = symRe.exec(ln.text);
          if (m) {
            origin = { path: relPath, line: ln.lineNo, col: m.index + 1 };
            break;
          }
        }
        if (!origin) {
          const startEntry = location.contextLines.find((ln) => ln.lineNo === location.startLine);
          const m = startEntry ? symRe.exec(startEntry.text) : null;
          if (startEntry && m) {
            origin = { path: relPath, line: startEntry.lineNo, col: m.index + 1 };
          }
        }
      }

      return { symbol: rawName, origin };
    },
    []
  );

  const runReferenceQuery = useCallback(
    async (query: ReferenceQuery, runOpts: { activateTab: boolean }) => {
      if (viewMode === "write") return;
      const request = ++referenceRequest.current;
      const { symbol } = query;
      if (runOpts.activateTab) {
        if (viewMode === "proofread") onChangeViewMode("read");
        setRightPanelTab("references");
        setRightSidebarOpen(true);
      }
      setReferences({ symbol, hits: [], state: "loading", status: "查找中…" });
      const isFileScopedAsmLocal =
        isAsmLocalLabel(symbol) &&
        Boolean(query.origin?.path) &&
        !markdownPath.test(query.origin!.path);
      // Pass unsaved buffers AND standalone (external / untitled) open buffers so Rust scans
      // live in-memory content as the single source of truth without stale disk coordinates.
      const dirtyOverrides: Record<string, string> = {};
      for (const tab of tabsRef.current) {
        const isMd = markdownPath.test(tab.relPath);
        const isNavSource = isSymbolNavigableLang(fileLanguage(tab.relPath));
        if (!isMd && !isNavSource) continue;
        if (isFileScopedAsmLocal && tab.relPath !== query.origin?.path) continue;
        if (tab.dirty || tab.externalPath || tab.isUntitled) {
          dirtyOverrides[tab.relPath] = tab.content;
        }
      }
      const hits = await bridge
        .findCodeReferences(query, dirtyOverrides, !isFileScopedAsmLocal)
        .catch(() => null);
      if (request !== referenceRequest.current) return;
      setReferences({
        symbol,
        hits: hits ?? [],
        state: hits ? "ready" : "error",
        status: !hits ? "工程查询失败" : undefined,
      });
    },
    [viewMode, onChangeViewMode, setRightPanelTab, setRightSidebarOpen, tabsRef]
  );

  const findReferences: FindReferences = useCallback(
    (query) => {
      if (contextRefSyncTimerRef.current !== null) {
        window.clearTimeout(contextRefSyncTimerRef.current);
        contextRefSyncTimerRef.current = null;
      }
      void runReferenceQuery(query, { activateTab: true });
    },
    [runReferenceQuery]
  );

  // Auto-appear & auto-sync the `引用` tab whenever `源码上下文` jumps to a symbol
  // (debounced 120ms so rapid history back/forward navigation cancels intermediate scans).
  useEffect(() => {
    if (viewMode === "write" || !currentCtxEntry) return;
    const query = extractContextReferenceQuery(currentCtxEntry.location);
    if (!query) {
      if (referencesRef.current && rightPanelTabRef.current !== "references") {
        setReferences(null);
      }
      return;
    }
    if (
      referencesRef.current?.symbol === query.symbol &&
      referencesRef.current.state !== "error"
    ) {
      return;
    }
    const scheduledAtRequest = referenceRequest.current;
    const timer = window.setTimeout(() => {
      contextRefSyncTimerRef.current = null;
      if (referenceRequest.current !== scheduledAtRequest) {
        return;
      }
      void runReferenceQuery(query, { activateTab: false });
    }, 120);
    contextRefSyncTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (contextRefSyncTimerRef.current === timer) {
        contextRefSyncTimerRef.current = null;
      }
    };
  }, [currentCtxEntry, viewMode, extractContextReferenceQuery, runReferenceQuery]);

  const openReference = useCallback(
    async (hit: ReferenceHit) => {
      if (!referencesRef.current || viewMode === "write") return;
      const activeSymbol = referencesRef.current.symbol;
      const request = ++openReferenceRequest.current;
      const { relPath, line, text } = hit;
      try {
        const source =
          tabsRef.current.find((tab) => tab.relPath === relPath)?.content ??
          (await bridge.readMarkdownFile(relPath));
        if (request !== openReferenceRequest.current) return;
        const lines = source.split(/\r?\n/);
        if (lines[line - 1] !== text) {
          pushToast("引用位置已变化", { tone: "info" });
          return;
        }
        handleOpenSymbolContext(
          {
            name: activeSymbol,
            kind: "reference",
            origin: { kind: "workspaceFile", relPath },
            filePath: relPath,
            relPath,
            startLine: line,
            endLine: line,
            signature: text.trim(),
            sourceEngine: hit.semantic ? "clangd" : "tree-sitter",
            contextLines: lines.map((lineText, i) => ({
              text: lineText,
              lineNo: i + 1,
              highlight: i + 1 === line,
            })),
          },
          null
        );
      } catch {
        pushToast("无法读取引用文件", { tone: "warning" });
      }
    },
    [viewMode, tabsRef, handleOpenSymbolContext, pushToast]
  );

  const handleTrackSymbol = useCallback(
    async (
      symbolName: string,
      contextCode?: string,
      origin?: { anchorSrc?: string; line?: number; col?: number }
    ) => {
      const curSel = selectionRef.current;
      const activeCode =
        contextCode !== undefined ? contextCode : curSel.kind === "code" ? curSel.code : "";
      const activeLang = curSel.kind === "code" ? curSel.language : "c";
      const res = await bridge.lookupCodeSymbol({
        symbolName,
        code: activeCode,
        language: activeLang,
        line: origin?.line,
        col: origin?.col,
        anchorSrc: origin?.anchorSrc ?? null,
        anchorStartLine: origin?.anchorSrc ? 1 : null,
        allowClangd: viewMode !== "write",
      });
      if (viewMode !== "write" && engineStatus?.mode !== "clangd") {
        void refreshEngineStatus();
      }
      if (res.definition) {
        handleOpenSymbolContext(res.definition, res.macroEval);
      } else if (res.macroEval) {
        handleOpenSymbolContext(buildFallbackMacroLocation(res.macroEval), res.macroEval);
      }
    },
    [viewMode, engineStatus?.mode, refreshEngineStatus, handleOpenSymbolContext]
  );

  const handleTrackSymbolStable = useCallback(
    (
      sym: string,
      contextCode?: string,
      origin?: { anchorSrc?: string; line?: number; col?: number }
    ) => {
      void handleTrackSymbol(sym, contextCode, origin);
    },
    [handleTrackSymbol]
  );

  const handleSelectPaletteSymbol = useCallback(
    (sym: SymbolSummary) => {
      void handleTrackSymbol(sym.name);
    },
    [handleTrackSymbol]
  );

  const handleContextBack = useCallback(() => {
    setStructSourcePref("context");
    setContextHistory((prev) =>
      prev.index > 0
        ? { ...prev, index: prev.index - 1, focusSeq: (prev.focusSeq ?? 0) + 1 }
        : prev
    );
  }, []);

  const handleContextForward = useCallback(() => {
    setStructSourcePref("context");
    setContextHistory((prev) =>
      prev.index >= 0 && prev.index < prev.entries.length - 1
        ? { ...prev, index: prev.index + 1, focusSeq: (prev.focusSeq ?? 0) + 1 }
        : prev
    );
  }, []);

  const handleContextJumpIndex = useCallback((targetIdx: number) => {
    setStructSourcePref("context");
    setContextHistory((prev) =>
      targetIdx >= 0 && targetIdx < prev.entries.length
        ? { ...prev, index: targetIdx, focusSeq: (prev.focusSeq ?? 0) + 1 }
        : prev
    );
  }, []);

  const handleCloseContextIndex = useCallback((targetIdx: number) => {
    setContextHistory((prev) => {
      if (targetIdx < 0 || targetIdx >= prev.entries.length) return prev;
      const nextEntries = prev.entries.filter((_, i) => i !== targetIdx);
      if (nextEntries.length === 0) {
        return { entries: [], index: -1, focusSeq: (prev.focusSeq ?? 0) + 1 };
      }
      if (targetIdx < prev.index) {
        return { entries: nextEntries, index: prev.index - 1, focusSeq: prev.focusSeq };
      }
      if (targetIdx === prev.index) {
        const nextIdx = Math.min(targetIdx, nextEntries.length - 1);
        return { entries: nextEntries, index: nextIdx, focusSeq: (prev.focusSeq ?? 0) + 1 };
      }
      return { entries: nextEntries, index: prev.index, focusSeq: prev.focusSeq };
    });
  }, []);

  const handleClearContext = useCallback(() => {
    setContextHistory((prev) => {
      const cur = prev.index >= 0 ? prev.entries[prev.index] : null;
      if (!cur) return { entries: [], index: -1, focusSeq: prev.focusSeq };
      return { entries: [cur], index: 0, focusSeq: prev.focusSeq };
    });
  }, []);

  const handleSelectInspector = useCallback(
    (next: InspectorSelection) => {
      const prev = selectionRef.current;
      if (prev.kind === "none" && next.kind === "none") return;
      if (
        prev.kind === "code" &&
        next.kind === "code" &&
        prev.pos === next.pos &&
        prev.sourceAnchor === next.sourceAnchor
      ) {
        return;
      }
      if (
        next.kind === "code" &&
        isCLikeLang(next.language) &&
        next.code.includes("struct")
      ) {
        setStructSourcePref("selection");
      }
      if (prev.kind === "diagram" && next.kind === "diagram" && prev.pos === next.pos) {
        return;
      }
      selectionRef.current = next;
      setSelection(next);
      if (
        next.kind === "hex" ||
        next.kind === "svd" ||
        next.kind === "annotation" ||
        next.kind === "pdf" ||
        next.kind === "eda"
      ) {
        setRightPanelTab("inspector");
        const wantsOpen = Boolean(next.autoOpen);
        if (wantsOpen && viewMode !== "write") {
          setRightSidebarOpen(true);
        }
      }
    },
    [setSelection, setRightPanelTab, setRightSidebarOpen, viewMode]
  );

  const handleOpenStructLayout = useCallback(
    (sel: InspectorSelection) => {
      setStructSourcePref("selection");
      handleSelectInspector(sel);
      setRightPanelTab("struct");
      setRightSidebarOpen(true);
      if (viewMode === "write") setViewMode("read");
    },
    [handleSelectInspector, viewMode, setRightPanelTab, setRightSidebarOpen, setViewMode]
  );

  const handleInspectSvdRegister = useCallback(
    (query: string) => {
      void (async () => {
        try {
          const [hit, chips] = await Promise.all([
            bridge.lookupSvdRegister(query),
            bridge.listSvdChips(),
          ]);
          if (!hit && chips.length === 0) {
            pushToast(`未加载 SVD 或未找到寄存器：${query}`, { tone: "warning" });
            return;
          }
          handleSelectInspector({
            kind: "svd",
            peripheral: hit?.peripheral ?? query.split(/->|\./)[0] ?? query,
            register: hit?.register.name,
            address: hit?.addressHex,
            resetValue: hit?.resetHex,
            autoOpen: true,
            hit,
            chips,
            onSelectRegister: (nextQ) => handleInspectSvdRegister(nextQ),
            onSelectChip: (chipId) => {
              void bridge.setActiveSvdChip(chipId).then(() => handleInspectSvdRegister(query));
            },
          });
          if (viewMode === "write") setViewMode("read");
        } catch (err) {
          pushToast(`查询寄存器失败：${String(err)}`, { tone: "warning" });
        }
      })();
    },
    [handleSelectInspector, pushToast, setViewMode, viewMode]
  );

  const resetForWorkspaceSwitch = useCallback(() => {
    referenceRequest.current++;
    setReferences(null);
    setContextHistory({ entries: [], index: -1 });
  }, []);

  return {
    references,
    contextHistory,
    structLayouts,
    structSourceLabel,
    structSourcePref,
    ctxFocusTarget,
    activeAbi,
    setActiveAbi,
    handleSelectInspector,
    handleOpenSymbolContext,
    findReferences,
    openReference,
    handleTrackSymbolStable,
    handleSelectPaletteSymbol,
    handleContextBack,
    handleContextForward,
    handleContextJumpIndex,
    handleCloseContextIndex,
    handleClearContext,
    handleOpenStructLayout,
    handleInspectSvdRegister,
    resetForWorkspaceSwitch,
  };
}
