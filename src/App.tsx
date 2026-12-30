import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FilePlus2, FileText, FolderOpen, MonitorCog } from "lucide-react";
import { fileLanguage, markdownPath } from "@/services/fileLanguage";
import { resolveMarkdownLinkTarget } from "@/utils/linkTarget";
import { parseImageFragment } from "@/editor/markdownRoundtrip";
import type {
  ClangdStatus,
  ContextMenuEntry,
  ContextMenuState,
  EdaSearchHit,
  InspectorSelection,
  OpenTab,
  OutlineItem,
} from "@/types/emde";
import { bridge } from "@/services/bridge";
import { TopBar, type TopBarTab } from "@/layout/TopBar";
import { LeftSidebar } from "@/layout/LeftSidebar";
import { CommandPalette, type PaletteCommand } from "@/layout/CommandPalette";
import { StatusBar } from "@/layout/StatusBar";
import { ToastHost } from "@/layout/ToastHost";
import { ContextMenu } from "@/layout/ContextMenu";
import { FindBar } from "@/layout/FindBar";
import type { LightboxImage, LightboxSvgDiagram } from "@/layout/ImageLightbox";
import type { AnnotationStudioRequest } from "@/layout/AnnotationStudioModal";
import { CloseConfirmModal, type CloseConfirmState } from "@/layout/CloseConfirmModal";
import {
  ProseMirrorEditor,
  type ProseMirrorEditorHandle,
} from "@/editor/ProseMirrorEditor";
import type { SourceEditorHandle } from "@/editor/SourceEditor";
import { setCtrlLocked, setCtrlPeekActiveAbi } from "@/codeblock/ctrlHoverPeek";
import { modKey } from "@/utils/platform";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import { buildPaletteCommands } from "@/app/buildPaletteCommands";
import { useSymbolInspector } from "@/app/useSymbolInspector";
import { usePreferencesAndToasts } from "@/app/usePreferencesAndToasts";
import { useWorkspaceDocuments } from "@/app/useWorkspaceDocuments";
import { useWorkspaceSync } from "@/app/useWorkspaceSync";
import { useDesktopShell } from "@/app/useDesktopShell";

import type {
  InspectorCallbacks,
  InspectorShellProps,
  InspectorWorkbenchData,
} from "@/layout/RightInspector";

const SourceEditor = React.lazy(async () => ({
  default: (await import("@/editor/SourceEditor")).SourceEditor,
}));
const RightInspector = React.lazy(async () => ({
  default: (await import("@/layout/RightInspector")).RightInspector,
}));
const HunkReviewModal = React.lazy(async () => ({
  default: (await import("@/layout/HunkReviewModal")).HunkReviewModal,
}));
const ImageLightbox = React.lazy(async () => ({
  default: (await import("@/layout/ImageLightbox")).ImageLightbox,
}));
const AnnotationStudioModal = React.lazy(async () => ({
  default: (await import("@/layout/AnnotationStudioModal")).AnnotationStudioModal,
}));
const DesktopIntegrationModal = React.lazy(async () => ({
  default: (await import("@/layout/DesktopIntegrationModal")).DesktopIntegrationModal,
}));

export const App: React.FC = () => {
  const prefs = usePreferencesAndToasts();
  const {
    sidebarOpen,
    setSidebarOpen,
    rightSidebarOpen,
    setRightSidebarOpen,
    rightPanelTab,
    setRightPanelTab,
    leftWidth,
    rightWidth,
    isRightExpandedWidth,
    viewMode,
    setViewMode,
    markdownMode,
    setEditorMode,
    theme,
    setTheme,
    themeRef,
    fontPreset,
    setFontPreset,
    readingWidth,
    setReadingWidth,
    fontSize,
    setFontSize,
    autoSaveEnabled,
    setAutoSaveEnabled,
    toasts,
    logs,
    pushLog,
    pushToast,
    dismissToast,
    dismissUndoToasts,
    collapseSidebarWithoutPersist,
    handleChangeViewMode,
    startResize,
    handleToggleExpandRightWidth,
    handleAdjustFontSize,
    handleResetFontSize,
    handleToggleReadingWidth,
    handleLoadCustomCss,
  } = prefs;

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const [annotationStudio, setAnnotationStudio] = useState<AnnotationStudioRequest | null>(null);
  const [desktopModalOpen, setDesktopModalOpen] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState<CloseConfirmState | null>(null);

  const [findOpen, setFindOpen] = useState(false);
  const [findShowReplace, setFindShowReplace] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [findMatchCount, setFindMatchCount] = useState(0);
  const [findActiveIdx, setFindActiveIdx] = useState(0);

  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const [selection, setSelection] = useState<InspectorSelection>({ kind: "none" });
  const [engineStatus, setEngineStatus] = useState<ClangdStatus | null>(null);

  const editorHandleRef = useRef<ProseMirrorEditorHandle | null>(null);
  const sourceHandleRef = useRef<SourceEditorHandle | null>(null);
  const [sourceScroller, setSourceScroller] = useState<HTMLElement | null>(null);
  const docScrollRef = useRef<HTMLDivElement | null>(null);
  const customThemeInputRef = useRef<HTMLInputElement | null>(null);
  const outlineLockUntilRef = useRef<number>(0);
  const lastLoggedEngineKeyRef = useRef<string>("");
  const windowRevealedRef = useRef<boolean>(false);
  const pendingExternalRef = useRef(new Map<string, string>());
  const lastDiskMtimeRef = useRef<Map<string, number>>(new Map());
  const onWorkspaceResetRef = useRef<() => void>(() => {});
  const onOpenExternalConflictRef = useRef<((tab: OpenTab) => void) | null>(null);
  const [externalConflictVersion, setExternalConflictVersion] = useState(0);
  const notifyExternalConflictChange = useCallback(
    () => setExternalConflictVersion((v) => v + 1),
    []
  );

  const revealWindowOnce = useCallback(() => {
    if (windowRevealedRef.current) return;
    windowRevealedRef.current = true;
    requestAnimationFrame(() => {
      void bridge.revealMainWindow(themeRef.current);
    });
  }, [themeRef]);

  const docs = useWorkspaceDocuments({
    autoSaveEnabled,
    markdownMode,
    setEditorMode,
    sourceScroller,
    docScrollRef,
    editorHandleRef,
    sourceHandleRef,
    pendingExternalRef,
    lastDiskMtimeRef,
    onWorkspaceResetRef,
    notifyExternalConflictChange,
    externalConflictVersion,
    onOpenExternalConflictRef,
    setSelection,
    setCloseConfirm,
    collapseSidebarWithoutPersist,
    revealWindowOnce,
    pushLog,
    pushToast,
  });

  const {
    workspace,
    setWorkspace,
    root,
    tree,
    setTree,
    setTabs,
    activeTabId,
    setActiveTabId,
    activeTab,
    isSourceFile,
    editorMode,
    wrapped,
    toggleWrap,
    recent,
    recentFiles,
    histories,
    tabHeaders,
    tabsRef,
    activeTabRef,
    activeTabIdRef,
    currentWorkspaceRef,
    writesRef,
    handleLaunchTargetsRef,
    openFile,
    openAbsFile,
    switchWorkspace,
    handleOpenWorkspaceDialog,
    handleOpenFileDialog,
    handleCreateFile,
    handleCreateDir,
    handleRenameEntry,
    handleDeleteEntry,
    handleDocChange,
    handleSave,
    handleSaveAs,
    handleNewUntitledTab,
    handleRevealInExplorer,
    handleSwitchTabToFolder,
    handleCloseTab,
    handleCloseOtherTabs,
    handleReopenClosedTab,
    canReopenClosedTab,
    recoveryDrafts,
    handleRecoverDrafts,
    handleDismissRecoveryDrafts,
    handleCycleTab,
    handleMoveTab,
    handleSelectTab,
  } = docs;

  useEffect(() => {
    dismissUndoToasts();
  }, [activeTabId, dismissUndoToasts]);

  const refreshEngineStatus = useCallback(async () => {
    try {
      const st = await bridge.getCodeEngineStatus();
      setEngineStatus(st);
      const key = `${st.mode}:${st.available}:${st.running}:${st.binaryPath ?? ""}`;
      if (key !== lastLoggedEngineKeyRef.current) {
        lastLoggedEngineKeyRef.current = key;
        pushLog("code", st.binaryPath ? `${st.message} · ${st.binaryPath}` : st.message);
      }
    } catch {
      // ignore probe errors
    }
  }, [pushLog]);

  const resetLastLoggedEngineKey = useCallback(() => {
    lastLoggedEngineKeyRef.current = "";
  }, []);

  const inspector = useSymbolInspector({
    viewMode,
    rightSidebarOpen,
    selection,
    sourceFile: isSourceFile ? activeTab : null,
    setSelection,
    rightPanelTab,
    engineStatus,
    tabsRef,
    setViewMode,
    setRightPanelTab,
    setRightSidebarOpen,
    onChangeViewMode: handleChangeViewMode,
    refreshEngineStatus,
    pushToast,
  });

  const {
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
  } = inspector;

  // Sync live ABI with Ctrl+Hover quick peek pill
  useEffect(() => {
    setCtrlPeekActiveAbi(activeAbi);
  }, [activeAbi]);

  // Auto-release sticky Ctrl exploration mode when switching into distraction-free Write mode
  useEffect(() => {
    if (viewMode === "write") setCtrlLocked(false);
  }, [viewMode]);

  const sync = useWorkspaceSync({
    workspace,
    root,
    activeTab,
    activeTabId,
    isSourceFile,
    editorMode,
    viewMode,
    paletteOpen,
    engineStatus,
    tabsRef,
    activeTabRef,
    currentWorkspaceRef,
    writesRef,
    pendingExternalRef,
    lastDiskMtimeRef,
    editorHandleRef,
    sourceHandleRef,
    notifyExternalConflictChange,
    setTree,
    setTabs,
    setActiveTabId,
    setActiveAbi,
    handleDocChange,
    refreshEngineStatus,
    resetLastLoggedEngineKey,
    pushLog,
    pushToast,
  });

  const {
    f8Highlights,
    proofreadIssues,
    anchorChecks,
    hunkReview,
    setHunkReview,
    workspaceSymbols,
    compileInfo,
    setCompileInfo,
    resetSyncForWorkspaceSwitch,
    handleToggleF8Term,
    handleClearAllF8,
    runProofread,
    handleOpenExternalConflict,
    handleKeepLocalExternal,
    handleApplyHunkMergedContent,
    handleOpenHistory,
    handlePasteImage,
    handleExtractDiagram,
    handleLargeHtmlPasted,
    handleHexDumpPasted,
  } = sync;

  useLayoutEffect(() => {
    onOpenExternalConflictRef.current = handleOpenExternalConflict;
  }, [handleOpenExternalConflict]);

  const activeHasExternalConflict = useMemo(
    () =>
      Boolean(
        activeTab &&
          !activeTab.isUntitled &&
          pendingExternalRef.current.has(activeTab.externalPath ?? activeTab.relPath)
      ),
    [activeTab, externalConflictVersion]
  );

  useEffect(() => {
    onWorkspaceResetRef.current = () => {
      resetForWorkspaceSwitch();
      resetSyncForWorkspaceSwitch();
      setOutline([]);
    };
  }, [resetForWorkspaceSwitch, resetSyncForWorkspaceSwitch]);

  useEffect(() => {
    if (editorMode === "source" || !activeTabId) {
      setOutline([]);
      setActiveOutlineId(null);
    }
    setSelection({ kind: "none" });
  }, [activeTabId, editorMode, isSourceFile]);

  // Outline scroll-spy: read committed outline via ref so typing above headings
  // never re-binds scroll listeners or triggers synchronous forced reflows.
  const outlineRef = useRef<OutlineItem[]>(outline);
  useLayoutEffect(() => {
    outlineRef.current = outline;
  }, [outline]);
  const outlineCount = outline.length;

  useEffect(() => {
    const container = docScrollRef.current;
    if (!container || editorMode !== "wysiwyg" || outlineCount === 0) return;

    let rafId = 0;
    const selector = ".ProseMirror :is(h1,h2,h3,h4,h5,h6)";
    let headings = container.querySelectorAll<HTMLElement>(selector);
    const syncActiveHeading = () => {
      rafId = 0;
      if (Date.now() < outlineLockUntilRef.current) return;
      const curOutline = outlineRef.current;
      if (curOutline.length === 0) return;
      if (headings.length !== curOutline.length) {
        headings = container.querySelectorAll(selector);
      }
      const topEdge = container.getBoundingClientRect().top + 96;
      let lo = 0;
      let hi = headings.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (!headings[mid].isConnected) {
          headings = container.querySelectorAll(selector);
          lo = 0;
          hi = headings.length;
          continue;
        }
        if (headings[mid].getBoundingClientRect().top <= topEdge) lo = mid + 1;
        else hi = mid;
      }
      const activeIdx = Math.max(0, lo - 1);
      const item = curOutline[activeIdx];
      if (item) setActiveOutlineId((prev) => (prev === item.id ? prev : item.id));
    };

    const onScroll = () => {
      if (!rafId) rafId = requestAnimationFrame(syncActiveHeading);
    };

    syncActiveHeading();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      container.removeEventListener("scroll", onScroll);
    };
  }, [outlineCount, editorMode, activeTab?.relPath]);

  const handleToggleEditorMode = useCallback(() => {
    if (isSourceFile) return;
    editorHandleRef.current?.flushPendingChanges();
    sourceHandleRef.current?.flushPendingChanges();
    setEditorMode((m) => (m === "wysiwyg" ? "source" : "wysiwyg"));
  }, [isSourceFile, setEditorMode]);

  const shell = useDesktopShell({
    workspace,
    activeTab,
    activeTabId,
    isSourceFile,
    editorMode,
    viewMode,
    autoSaveEnabled,
    paletteOpen,
    hunkReview,
    lightboxImage,
    annotationStudio,
    desktopModalOpen,
    closeConfirm,
    contextMenu,
    tabsRef,
    activeTabRef,
    activeTabIdRef,
    writesRef,
    pendingExternalRef,
    editorHandleRef,
    sourceHandleRef,
    handleLaunchTargetsRef,
    revealWindowOnce,
    setContextMenu,
    setPaletteOpen,
    setFindOpen,
    setFindShowReplace,
    setSidebarOpen,
    setRightSidebarOpen,
    setFontSize,
    setCloseConfirm,
    setTree,
    handleDocChange,
    handleSave,
    handleSaveAs,
    handleNewUntitledTab,
    handleOpenFileDialog,
    handleOpenWorkspaceDialog,
    handleCloseTab,
    handleReopenClosedTab,
    handleCycleTab,
    handleToggleEditorMode,
    handleChangeViewMode,
    pushLog,
    pushToast,
  });

  const { isDragOver, handleToggleFullscreen, handlePrint } = shell;

  // Sync FindBar search highlights whenever query/index/editorMode changes
  useEffect(() => {
    if (!findOpen) {
      editorHandleRef.current?.clearSearch();
      sourceHandleRef.current?.clearSearch();
      setFindMatchCount(0);
      return;
    }
    const count =
      editorMode === "source"
        ? sourceHandleRef.current?.setSearch(findQuery, findActiveIdx) ?? 0
        : editorHandleRef.current?.setSearch(findQuery, findActiveIdx) ?? 0;
    setFindMatchCount(count);
    if (count > 0 && findActiveIdx >= count) {
      setFindActiveIdx(0);
    }
  }, [findOpen, findQuery, findActiveIdx, editorMode, activeTab?.relPath]);

  const handleChangeFindQuery = useCallback((q: string) => {
    setFindQuery(q);
    setFindActiveIdx(0);
  }, []);

  const handleToggleFindReplace = useCallback(() => {
    setFindShowReplace((v) => !v);
  }, []);

  const handleFindPrev = useCallback(() => {
    setFindActiveIdx((i) =>
      findMatchCount > 0 ? (i - 1 + findMatchCount) % findMatchCount : 0
    );
  }, [findMatchCount]);

  const handleFindNext = useCallback(() => {
    setFindActiveIdx((i) => (findMatchCount > 0 ? (i + 1) % findMatchCount : 0));
  }, [findMatchCount]);

  const handleReplaceOne = useCallback(() => {
    if (!findQuery.trim()) return;
    const remaining =
      editorMode === "wysiwyg"
        ? editorHandleRef.current?.replaceCurrent(replaceText) ?? 0
        : sourceHandleRef.current?.replaceCurrent(findQuery, findActiveIdx, replaceText) ?? 0;
    setFindMatchCount(remaining);
  }, [editorMode, findActiveIdx, findQuery, replaceText]);

  const handleReplaceAll = useCallback(() => {
    if (!findQuery.trim()) return;
    const count =
      editorMode === "wysiwyg"
        ? editorHandleRef.current?.replaceAll(replaceText) ?? 0
        : sourceHandleRef.current?.replaceAll(findQuery, replaceText) ?? 0;
    setFindMatchCount(0);
    if (count > 0) {
      pushToast(`已替换 ${count} 处`, { tone: "success", ms: 2000 });
    }
  }, [editorMode, findQuery, pushToast, replaceText]);

  const handleCloseFind = useCallback(() => {
    setFindOpen(false);
    setFindShowReplace(false);
    setFindQuery("");
  }, []);

  const handleJumpOutline = useCallback(
    (pos: number) => {
      const hit = outline.find((o) => o.pos === pos);
      if (hit) {
        setActiveOutlineId(hit.id);
        outlineLockUntilRef.current = Date.now() + 550;
      }
      editorHandleRef.current?.scrollToPos(pos);
    },
    [outline]
  );

  const handleJumpIssueLine = useCallback(
    (lineNo: number) => {
      if (editorMode === "source") {
        sourceHandleRef.current?.scrollToLine(lineNo);
      } else {
        editorHandleRef.current?.scrollToLine(lineNo);
      }
    },
    [editorMode]
  );

  const handleOpenContextMenu = useCallback(
    (x: number, y: number, items: ContextMenuEntry[]) => {
      setContextMenu({ x, y, items });
    },
    []
  );

  const handlePickImage = useCallback(() => {
    const curTab = activeTabRef.current;
    if (!curTab) return;
    if (curTab.isUntitled) {
      pushToast("请先保存当前未命名文档，再插入本地图片", { tone: "warning" });
      return;
    }
    void (async () => {
      try {
        const imgPath = await bridge.openImageDialog();
        if (!imgPath) return;
        const saved = await bridge.importDroppedImage(
          imgPath,
          curTab.externalPath ?? curTab.relPath,
          Boolean(curTab.externalPath)
        );
        const alt = saved.fileName.replace(/\.[^.]+$/, "");
        editorHandleRef.current?.insertImage(saved.markdownPath, alt);
        if (!curTab.externalPath) {
          void bridge.listWorkspaceTree().then(setTree).catch(() => {});
        }
        pushToast(`已插入图片 ${saved.fileName}`, { tone: "success", ms: 2000 });
      } catch (err) {
        pushToast(`插入图片失败：${String(err)}`, { tone: "warning" });
      }
    })();
  }, [activeTabRef, pushToast, setTree]);

  const handleOpenFind = useCallback(() => {
    setFindOpen(true);
    setFindShowReplace(false);
  }, []);

  const handleSaveCommand = useCallback(() => {
    void handleSave(false);
  }, [handleSave]);

  const handleToggleAutoSave = useCallback(() => {
    setAutoSaveEnabled((v) => !v);
  }, [setAutoSaveEnabled]);
  const handleOpenActiveExternalConflict = useCallback(() => {
    handleOpenExternalConflict();
  }, [handleOpenExternalConflict]);
  const handleRecoverDraftsCommand = useCallback(() => {
    void handleRecoverDrafts();
  }, [handleRecoverDrafts]);

  const handleSaveAsCommand = useCallback(() => {
    void handleSaveAs();
  }, [handleSaveAs]);

  const handleMountSvdFile = useCallback(() => {
    void (async () => {
      try {
        const picked = await bridge.openSvdDialog();
        if (!picked) return;
        const chips = await bridge.mountSvdFile(picked);
        const active = chips.find((c) => c.isActive) ?? chips[chips.length - 1];
        pushToast(
          active
            ? `已挂载 SVD：${active.chipName}（${active.peripheralCount} 外设）`
            : "已挂载 SVD 文件",
          { tone: "success" }
        );
      } catch (err) {
        pushToast(`挂载 SVD 失败：${String(err)}`, { tone: "warning" });
      }
    })();
  }, [pushToast]);

  const handleGenerateAgentRules = useCallback(
    (target: "agentsMd" | "claudeMd" | "cursorRule") => {
      void (async () => {
        try {
          const res = await bridge.generateAgentRules(target);
          void bridge.listWorkspaceTree().then(setTree).catch(() => {});
          pushToast(
            res.updatedExisting
              ? `已更新 EMDE 协作规则：${res.relPath}`
              : `已写入 EMDE 协作规则：${res.relPath}`,
            { tone: "success" }
          );
        } catch (err) {
          pushToast(`生成协作规则失败：${String(err)}`, { tone: "warning" });
        }
      })();
    },
    [pushToast, setTree]
  );

  const handleExportInteractiveHtml = useCallback(() => {
    const cur = activeTabRef.current;
    if (!cur) return;
    void (async () => {
      try {
        const stem = cur.name.replace(/\.(md|markdown|mdown|mkd)$/i, "") || "document";
        const outputPath = await bridge.saveHtmlDialog(`${stem}.html`);
        if (!outputPath) return;

        // Pre-render any Mermaid fences with exact 0-based fenceIndex matching ViewerApp & Rust exporter
        const stripped = cur.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
        const lines = stripped.split(/\r?\n/);
        const mermaidBlocks: Array<{ key: string; code: string }> = [];
        let fenceIdx = 0;
        for (let i = 0; i < lines.length; ) {
          const t = lines[i].trimStart();
          if (t.startsWith("```") || t.startsWith("~~~")) {
            const ch = t[0];
            let fLen = 0;
            while (fLen < t.length && t[fLen] === ch) fLen++;
            const lang = (t.slice(fLen).trim().split(/\s+/)[0] || "").toLowerCase();
            i++;
            const buf: string[] = [];
            while (i < lines.length) {
              const lt = lines[i].trimStart();
              let cLen = 0;
              while (cLen < lt.length && lt[cLen] === ch) cLen++;
              if (cLen >= fLen && lt.slice(cLen).trim() === "") {
                i++;
                break;
              }
              buf.push(lines[i]);
              i++;
            }
            if (lang === "mermaid") {
              mermaidBlocks.push({ key: String(fenceIdx), code: buf.join("\n") });
            }
            fenceIdx++;
          } else {
            i++;
          }
        }

        const mermaidSvgs: Record<string, string> = {};
        if (mermaidBlocks.length > 0) {
          try {
            const { renderMermaidToSvg } = await import("@/codeblock/mermaidPreview");
            for (const blk of mermaidBlocks) {
              try {
                mermaidSvgs[blk.key] = await renderMermaidToSvg(blk.code, theme);
              } catch {
                // Skip invalid mermaid block without aborting HTML export
              }
            }
          } catch {
            // Mermaid chunk unavailable
          }
        }

        const res = await bridge.exportInteractiveHtml({
          markdown: cur.content,
          title: stem,
          theme,
          docPath: cur.isUntitled ? null : cur.externalPath ?? cur.relPath,
          outputPath,
          mermaidSvgs,
        });
        const kb = Math.max(1, Math.round(res.bytesWritten / 1024));
        const warnSuffix =
          res.warnings.length > 0 ? `（含 ${res.warnings.length} 条提示）` : "";
        pushToast(`已导出单文件交互式 HTML（${kb} KB）${warnSuffix}`, { tone: "success" });
      } catch (err) {
        pushToast(`导出交互式 HTML 失败：${String(err)}`, { tone: "warning" });
      }
    })();
  }, [activeTabRef, pushToast, theme]);

  const paletteCommands = useMemo<PaletteCommand[]>(
    () =>
      !paletteOpen
        ? []
        : buildPaletteCommands({
            recent,
            recentFiles,
            theme,
            fontPreset,
            readingWidth,
            editorMode,
            viewMode,
            sidebarOpen,
            rightSidebarOpen,
            autoSaveEnabled,
            onNewUntitled: handleNewUntitledTab,
            onOpenFileDialog: () => void handleOpenFileDialog(),
            onReopenClosedTab: canReopenClosedTab ? handleReopenClosedTab : undefined,
            onSave: () => void handleSave(false),
            onSaveAs: () => void handleSaveAs(),
            onRevealActiveInExplorer:
              activeTab && !activeTab.isUntitled
                ? () => handleRevealInExplorer(activeTab.externalPath ?? activeTab.relPath)
                : undefined,
            onOpenDesktopIntegration: () => setDesktopModalOpen(true),
            onMountSvdFile: handleMountSvdFile,
            onGenerateAgentRules: handleGenerateAgentRules,
            onExportInteractiveHtml: activeTab ? handleExportInteractiveHtml : undefined,
            onToggleFullscreen: handleToggleFullscreen,
            onPrint: () => void handlePrint(),
            onOpenFind: handleOpenFind,
            onOpenReplace: () => {
              setFindOpen(true);
              setFindShowReplace(true);
            },
            onOpenHistory: handleOpenHistory,
            onToggleAutoSave: () => setAutoSaveEnabled((v) => !v),
            onToggleEditorMode: handleToggleEditorMode,
            onToggleWrap: isSourceFile ? toggleWrap : undefined,
            wrapped,
            onToggleSidebar: () => setSidebarOpen((v) => !v),
            onToggleRightSidebar: () => {
              if (viewMode === "write") {
                handleChangeViewMode("read");
                setRightSidebarOpen(true);
              } else {
                setRightSidebarOpen((v) => !v);
              }
            },
            onChangeViewMode: handleChangeViewMode,
            onChangeTheme: setTheme,
            onChangeFontPreset: setFontPreset,
            onChangeReadingWidth: setReadingWidth,
            onZoomIn: () => handleAdjustFontSize(1),
            onZoomOut: () => handleAdjustFontSize(-1),
            onZoomReset: handleResetFontSize,
            onTriggerCustomCss: () => customThemeInputRef.current?.click(),
            onOpenWorkspaceDialog: () => void handleOpenWorkspaceDialog(),
            onOpenRecentFile: (absPath) => void openAbsFile(absPath),
            onClearAllF8: handleClearAllF8,
            onSyncAllDrifted: () => editorHandleRef.current?.syncAllDrifted() ?? 0,
            onSwitchWorkspace: (path) => void switchWorkspace(path, true),
            onSetCompileInfo: setCompileInfo,
            onSetWorkspace: setWorkspace,
            onSetTree: setTree,
            onOpenBenchmarkTab: (tab) => {
              setTabs((prev) => [...prev.filter((t) => t.id !== tab.id), tab]);
              setActiveTabId(tab.id);
            },
            pushLog,
            pushToast,
          }),
    [
      paletteOpen,
      activeTab,
      isSourceFile,
      handleToggleEditorMode,
      toggleWrap,
      wrapped,
      recent,
      recentFiles,
      switchWorkspace,
      openAbsFile,
      theme,
      fontPreset,
      readingWidth,
      editorMode,
      viewMode,
      sidebarOpen,
      rightSidebarOpen,
      autoSaveEnabled,
      handleNewUntitledTab,
      handleOpenFileDialog,
      canReopenClosedTab,
      handleReopenClosedTab,
      handleSave,
      handleSaveAs,
      handleMountSvdFile,
      handleGenerateAgentRules,
      handleExportInteractiveHtml,
      handleRevealInExplorer,
      handleToggleFullscreen,
      handlePrint,
      handleOpenFind,
      handleOpenHistory,
      setReadingWidth,
      handleAdjustFontSize,
      handleResetFontSize,
      handleOpenWorkspaceDialog,
      handleChangeViewMode,
      handleClearAllF8,
      setAutoSaveEnabled,
      setCompileInfo,
      setFontPreset,
      setRightSidebarOpen,
      setSidebarOpen,
      setTheme,
      setTree,
      setWorkspace,
      setTabs,
      setActiveTabId,
      pushToast,
      pushLog,
    ]
  );

  // Stable callbacks so toggling CommandPalette (Ctrl+K) NEVER re-renders heavy editor or sidebars
  const handleToggleSidebar = useCallback(() => setSidebarOpen((v) => !v), [setSidebarOpen]);
  const handleToggleRightSidebar = useCallback(
    () => setRightSidebarOpen((v) => !v),
    [setRightSidebarOpen]
  );
  const handleCloseRightSidebar = useCallback(
    () => setRightSidebarOpen(false),
    [setRightSidebarOpen]
  );
  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handleSelectPaletteEda = useCallback(
    (hit: EdaSearchHit) => {
      handleSelectInspector({
        kind: "eda",
        designator: hit.kind === "component" ? hit.name : null,
        netName: hit.kind === "net" ? hit.name : null,
        projectHint: hit.projectId,
        autoOpen: true,
        onTrackSymbol: handleTrackSymbolStable,
        onFindReferences: findReferences,
      });
    },
    [handleSelectInspector, handleTrackSymbolStable, findReferences]
  );

  const handleOpenFileStable = useCallback(
    (p: string) => {
      const lower = p.toLowerCase();
      if (lower.endsWith(".pdf")) {
        handleSelectInspector({
          kind: "pdf",
          src: p,
          docPath: null,
          title: p.split("/").pop() || p,
          page: 1,
          rect: null,
          autoOpen: true,
        });
        return;
      }
      if (lower.endsWith(".epro2") || lower.endsWith(".epro") || lower.endsWith(".enet")) {
        handleSelectInspector({
          kind: "eda",
          projectHint: p,
          autoOpen: true,
          onTrackSymbol: handleTrackSymbolStable,
          onFindReferences: findReferences,
        });
        return;
      }
      void openFile(p);
    },
    [openFile, handleSelectInspector, handleTrackSymbolStable, findReferences]
  );
  const handleCreateFileStable = useCallback(
    (p: string) => void handleCreateFile(p),
    [handleCreateFile]
  );
  const handleCreateDirStable = useCallback(
    (p: string) => void handleCreateDir(p),
    [handleCreateDir]
  );
  const handleRenameEntryStable = useCallback(
    (o: string, n: string) => void handleRenameEntry(o, n),
    [handleRenameEntry]
  );
  const handleDeleteEntryStable = useCallback(
    (p: string, isDir: boolean) => void handleDeleteEntry(p, isDir),
    [handleDeleteEntry]
  );
  const handleOpenLightbox = useCallback(
    (
      src: string,
      alt: string,
      rawSrc?: string,
      adaptKey?: string,
      asciiDiagram?: { code: string; title?: string },
      svgDiagram?: LightboxSvgDiagram
    ) => {
      setLightboxImage({ src, alt, rawSrc, adaptKey, asciiDiagram, svgDiagram });
    },
    []
  );

  const handleAnnotateImage = useCallback(
    (pos: number, rawSrc: string, alt: string) => {
      const curTab = activeTabRef.current;
      const docPath = curTab && !curTab.isUntitled ? curTab.relPath : null;
      void (async () => {
        try {
          const created = await bridge.createAnnotationForImage(docPath, rawSrc, alt);
          editorHandleRef.current?.replaceImageWithAnnotationEmbed(
            pos,
            created.markdownSrc,
            alt,
            created.annFileName
          );
          const baseImageUrl = bridge.resolveAssetUrl("", created.loaded.baseImageRelPath);
          setAnnotationStudio({
            title: alt || created.annFileName,
            baseImageUrl,
            doc: created.loaded.doc,
            onSave: async (nextDoc, pngBase64) => {
              await bridge.saveAnnotationSidecar({
                currentDocPath: docPath,
                imgSrc: created.markdownSrc,
                annParam: created.annFileName,
                doc: nextDoc,
                pngBase64,
              });
              pushToast(`已保存标注并合成静态图：${created.annFileName}`, { tone: "success" });
            },
          });
        } catch (err) {
          pushToast(`创建分层标注失败：${String(err)}`, { tone: "warning" });
        }
      })();
    },
    [pushToast]
  );

  const pendingHeadingFragmentRef = useRef<{ relPath: string; fragment: string } | null>(null);
  useEffect(() => {
    const pending = pendingHeadingFragmentRef.current;
    if (!pending || activeTab?.relPath !== pending.relPath || editorMode !== "wysiwyg") return;
    if (!editorHandleRef.current) return;
    pendingHeadingFragmentRef.current = null;
    requestAnimationFrame(() => {
      const ok = editorHandleRef.current?.scrollToHeading(pending.fragment);
      if (ok === false) {
        pushToast(`未找到标题：#${pending.fragment}`, { tone: "info" });
      }
    });
  }, [activeTab?.relPath, editorMode, outline, pushToast]);

  const handleOpenMarkdownLink = useCallback(
    (rawHref: string) => {
      const currentRelPath = activeTabRef.current?.relPath ?? "";
      const resolved = resolveMarkdownLinkTarget(currentRelPath, rawHref);
      if (!resolved) {
        pushToast(`无法打开链接：${rawHref}`, { tone: "warning" });
        return;
      }
      if (resolved.kind === "external") {
        void bridge.openExternalUrl(resolved.url).catch((err) => {
          pushToast(`无法打开外部链接：${String(err)}`, { tone: "warning" });
        });
        return;
      }
      if (resolved.kind === "anchor") {
        const ok = editorHandleRef.current?.scrollToHeading(resolved.fragment);
        if (ok === false) {
          pushToast(`未找到标题：#${resolved.fragment}`, { tone: "info" });
        }
        return;
      }
      if (resolved.relPath.toLowerCase().endsWith(".pdf")) {
        const parsed = parseImageFragment(rawHref);
        const page = parsed.kind === "pdf_crop" ? parsed.page : 1;
        const rect = parsed.kind === "pdf_crop" ? parsed.rect ?? null : null;
        handleSelectInspector({
          kind: "pdf",
          src: resolved.relPath,
          docPath: null,
          title: resolved.relPath.split("/").pop() || resolved.relPath,
          page,
          rect,
          autoOpen: true,
        });
        return;
      }
      if (resolved.relPath === currentRelPath) {
        if (resolved.fragment) {
          const ok = editorHandleRef.current?.scrollToHeading(resolved.fragment);
          if (ok === false) {
            pushToast(`未找到标题：#${resolved.fragment}`, { tone: "info" });
          }
        }
        return;
      }
      void (async () => {
        const alreadyOpen = tabsRef.current.some((t) => t.relPath === resolved.relPath);
        if (!alreadyOpen) {
          const st = await bridge.statFile(resolved.relPath).catch(() => null);
          if (st && !st.exists) {
            pushToast(`找不到文件：${resolved.relPath}`, { tone: "warning" });
            return;
          }
        }
        if (resolved.fragment && markdownPath.test(resolved.relPath)) {
          pendingHeadingFragmentRef.current = {
            relPath: resolved.relPath,
            fragment: resolved.fragment,
          };
        }
        await openFile(resolved.relPath);
      })();
    },
    [activeTabRef, handleSelectInspector, openFile, pushToast, tabsRef]
  );

  const handleAnchorSynced = useCallback(
    (label: string) => {
      const syncedTabId = activeTabRef.current?.id;
      pushLog("sync", `已同步 ${label}`);
      pushToast(`已同步 ${label}`, {
        tone: "success",
        actionLabel: "撤销",
        dismissOnUndo: true,
        onAction: () => {
          if (activeTabRef.current?.id === syncedTabId) {
            editorHandleRef.current?.undo({ preserveScroll: true });
          }
        },
      });
    },
    [activeTabRef, pushLog, pushToast]
  );

  const pendingDriftFocusRef = useRef<{ src: string; locatorLabel: string } | null>(null);
  useEffect(() => {
    const pending = pendingDriftFocusRef.current;
    if (!pending || editorMode !== "wysiwyg" || !editorHandleRef.current) return;
    pendingDriftFocusRef.current = null;
    editorHandleRef.current.focusDriftAnchor(pending.src, pending.locatorLabel);
  }, [editorMode, activeTabId]);

  const handleFocusDriftAnchor = useCallback(
    (src: string, locatorLabel: string) => {
      if (isSourceFile) return;
      if (editorMode === "source") {
        pendingDriftFocusRef.current = { src, locatorLabel };
        setEditorMode("wysiwyg");
      } else {
        editorHandleRef.current?.focusDriftAnchor(src, locatorLabel);
      }
    },
    [editorMode, isSourceFile, setEditorMode]
  );

  const handleSyncSingleDrift = useCallback((src: string, locatorLabel: string) => {
    editorHandleRef.current?.syncSingleDriftAnchor(src, locatorLabel);
  }, []);

  const handleSyncAllDrifted = useCallback(() => {
    const n = editorHandleRef.current?.syncAllDrifted() ?? 0;
    if (n > 0) {
      pushToast(`已同步 ${n} 处漂移源码（Ctrl+Z 可撤回）`, { tone: "success" });
    }
  }, [pushToast]);

  const handleRefreshProofread = useCallback(() => {
    void runProofread();
  }, [runProofread]);
  const handleCycleF8Term = useCallback(
    (term: string) => handleToggleF8Term(term, false),
    [handleToggleF8Term]
  );
  const handleRemoveF8Term = useCallback(
    (term: string) => handleToggleF8Term(term, true),
    [handleToggleF8Term]
  );
  const handleMountActiveFolder = useCallback(() => {
    const cur = activeTabRef.current;
    if (!cur?.externalPath) return;
    void handleSwitchTabToFolder(cur);
  }, [activeTabRef, handleSwitchTabToFolder]);
  const handleJumpPaletteOutline = useCallback((pos: number) => {
    editorHandleRef.current?.scrollToPos(pos);
  }, []);
  const handleOpenDesktopIntegration = useCallback(() => setDesktopModalOpen(true), []);
  const handleRevealTabInExplorer = useCallback(
    (tab: TopBarTab) => {
      if (tab.isUntitled) return;
      handleRevealInExplorer(tab.externalPath ?? tab.relPath);
    },
    [handleRevealInExplorer]
  );
  const handleCopyFullPathFromTree = useCallback(
    (relPath: string) => {
      const wsRoot = currentWorkspaceRef.current?.workspaceRoot;
      const full = wsRoot ? `${wsRoot.replace(/\/+$/, "")}/${relPath}` : relPath;
      void writeClipboardSafe(full);
    },
    [currentWorkspaceRef]
  );
  const handleDesktopModalToast = useCallback(
    (message: string, tone?: "info" | "success" | "warning") => {
      pushToast(message, { tone: tone ?? "info" });
    },
    [pushToast]
  );

  const driftedAnchors = useMemo(
    () => anchorChecks.filter((a) => a.status === "drifted"),
    [anchorChecks]
  );
  const engineLabel = useMemo(
    () =>
      compileInfo && compileInfo.sourceKind !== "none"
        ? `${
            compileInfo.sourceKind === "keil_uvprojx"
              ? "Keil"
              : compileInfo.sourceKind === "iar_ewp"
              ? "IAR"
              : compileInfo.sourceKind === "auto_directory"
              ? "目录索引"
              : "CMake"
          } · ${engineStatus?.mode === "clangd" ? "clangd" : "TS"}`
        : undefined,
    [compileInfo, engineStatus]
  );
  const engineTitle = useMemo(() => {
    if (!engineStatus) return undefined;
    return engineStatus.binaryPath
      ? `${engineStatus.message} (${engineStatus.binaryPath})`
      : engineStatus.message;
  }, [engineStatus]);

  const workspaceName = workspace
    ? workspace.workspaceRoot.split("/").pop() || "EMDE"
    : "打开目录";

  const showRightInspector = viewMode !== "write" && rightSidebarOpen;
  const [rightInspectorMounted, setRightInspectorMounted] = useState(showRightInspector);
  useEffect(() => {
    if (showRightInspector && !rightInspectorMounted) {
      setRightInspectorMounted(true);
    }
  }, [showRightInspector, rightInspectorMounted]);
  const shouldMountRightInspector = showRightInspector || rightInspectorMounted;

  const handleInsertPdfExcerpt = useCallback(
    (markdownSrc: string, alt: string) => {
      const curTab = activeTabRef.current;
      if (!curTab || !markdownPath.test(curTab.relPath)) {
        pushToast("请先打开一个 Markdown 文档再插入切片", { tone: "info" });
        return;
      }
      if (editorMode === "wysiwyg" && editorHandleRef.current) {
        editorHandleRef.current.insertPdfExcerpt(markdownSrc, alt);
      } else if (sourceHandleRef.current) {
        sourceHandleRef.current.insertTextAtCursor(`\n![${alt}](${markdownSrc})\n`);
      } else {
        return;
      }
      pushToast(`已插入手册切片「${alt}」`, { tone: "success", ms: 2000 });
    },
    [activeTabRef, editorMode, pushToast]
  );

  const handleInsertMarkdownLink = useCallback(
    (label: string, href: string) => {
      const curTab = activeTabRef.current;
      if (!curTab || !markdownPath.test(curTab.relPath)) {
        pushToast("请先打开一个 Markdown 文档再插入链接", { tone: "info" });
        return;
      }
      if (editorMode === "wysiwyg" && editorHandleRef.current) {
        editorHandleRef.current.insertMarkdownLink(label, href);
      } else if (sourceHandleRef.current) {
        sourceHandleRef.current.insertTextAtCursor(`[${label}](${href})`);
      } else {
        return;
      }
      pushToast(`已插入链接「${label}」`, { tone: "success", ms: 1800 });
    },
    [activeTabRef, editorMode, pushToast]
  );

  const handleInsertEdaEmbed = useCallback(
    (markdownSrc: string, alt: string) => {
      const curTab = activeTabRef.current;
      if (!curTab || !markdownPath.test(curTab.relPath)) {
        pushToast("请先打开一个 Markdown 文档再插入原理图", { tone: "info" });
        return;
      }
      if (editorMode === "wysiwyg" && editorHandleRef.current) {
        editorHandleRef.current.insertPdfExcerpt(markdownSrc, alt);
      } else if (sourceHandleRef.current) {
        sourceHandleRef.current.insertTextAtCursor(`\n![${alt}](${markdownSrc})\n`);
      } else {
        return;
      }
      pushToast(`已插入原理图「${alt}」`, { tone: "success", ms: 2000 });
    },
    [activeTabRef, editorMode, pushToast]
  );

  const handleInsertMarkdownBlock = useCallback(
    (markdown: string, toastLabel?: string) => {
      const curTab = activeTabRef.current;
      if (!curTab || !markdownPath.test(curTab.relPath)) {
        pushToast("请先打开一个 Markdown 文档再插入内容", { tone: "info" });
        return;
      }
      if (editorMode === "wysiwyg" && editorHandleRef.current) {
        editorHandleRef.current.insertMarkdownBlock(markdown);
      } else if (sourceHandleRef.current) {
        sourceHandleRef.current.insertTextAtCursor(`\n${markdown}\n`);
      } else {
        return;
      }
      pushToast(toastLabel || "已插入内容到文档", { tone: "success", ms: 2000 });
    },
    [activeTabRef, editorMode, pushToast]
  );

  const activeDocKey = activeTab ? (activeTab.isUntitled ? activeTab.id : activeTab.relPath) : "";
  const activeMarkdownDocPath =
    activeTab && !activeTab.isUntitled && markdownPath.test(activeTab.relPath)
      ? activeTab.relPath
      : null;
  const inspectorShell = useMemo<InspectorShellProps>(
    () => ({
      open: rightSidebarOpen,
      width: rightWidth,
      isExpandedWidth: isRightExpandedWidth,
      docKey: activeDocKey,
      activeDocPath: activeMarkdownDocPath,
      theme,
      viewMode,
      f8Highlights,
      activeTab: rightPanelTab,
      selection,
    }),
    [
      rightSidebarOpen,
      rightWidth,
      isRightExpandedWidth,
      activeDocKey,
      activeMarkdownDocPath,
      theme,
      viewMode,
      f8Highlights,
      rightPanelTab,
      selection,
    ]
  );

  const openDocKeys = useMemo(
    () => tabHeaders.map((t) => (t.isUntitled ? t.id : t.relPath)),
    [tabHeaders]
  );

  const focusedStructTarget = structSourcePref === "context" ? ctxFocusTarget : null;
  const inspectorWorkbench = useMemo<InspectorWorkbenchData>(
    () => ({
      proofreadIssues,
      references,
      contextHistory,
      structLayouts,
      structSourceLabel,
      focusedStructTarget,
      activeAbi,
    }),
    [
      proofreadIssues,
      references,
      contextHistory,
      structLayouts,
      structSourceLabel,
      focusedStructTarget,
      activeAbi,
    ]
  );

  const inspectorCallbacks = useMemo<InspectorCallbacks>(
    () => ({
      onToggleExpandWidth: handleToggleExpandRightWidth,
      onChangeTab: setRightPanelTab,
      onChangeAbi: setActiveAbi,
      onOpenLightbox: handleOpenLightbox,
      onOpenLink: handleOpenMarkdownLink,
      onInsertPdfExcerpt: handleInsertPdfExcerpt,
      onInsertEdaEmbed: handleInsertEdaEmbed,
      onInsertMarkdownLink: handleInsertMarkdownLink,
      onInsertMarkdownBlock: handleInsertMarkdownBlock,
      onToggleF8Term: handleToggleF8Term,
      onClearAllF8: handleClearAllF8,
      onFindReferences: findReferences,
      onOpenReference: openReference,
      onTrackSymbol: handleTrackSymbolStable,
      onOpenSymbolContext: handleOpenSymbolContext,
      onContextBack: handleContextBack,
      onContextForward: handleContextForward,
      onContextJumpIndex: handleContextJumpIndex,
      onCloseContextIndex: handleCloseContextIndex,
      onClearContext: handleClearContext,
      onRefreshProofread: handleRefreshProofread,
      onJumpIssueLine: handleJumpIssueLine,
      onOpenContextMenu: handleOpenContextMenu,
      onClose: handleCloseRightSidebar,
    }),
    [
      handleToggleExpandRightWidth,
      setRightPanelTab,
      setActiveAbi,
      handleOpenLightbox,
      handleOpenMarkdownLink,
      handleInsertPdfExcerpt,
      handleInsertEdaEmbed,
      handleInsertMarkdownLink,
      handleInsertMarkdownBlock,
      handleToggleF8Term,
      handleClearAllF8,
      findReferences,
      openReference,
      handleTrackSymbolStable,
      handleOpenSymbolContext,
      handleContextBack,
      handleContextForward,
      handleContextJumpIndex,
      handleCloseContextIndex,
      handleClearContext,
      handleRefreshProofread,
      handleJumpIssueLine,
      handleOpenContextMenu,
      handleCloseRightSidebar,
    ]
  );

  return (
    <div className="emde-app" data-view-mode={viewMode}>
      <input
        ref={customThemeInputRef}
        type="file"
        accept=".css"
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleLoadCustomCss(f);
          e.target.value = "";
        }}
      />

      <TopBar
        workspaceName={workspaceName}
        workspaceRoot={workspace?.workspaceRoot ?? null}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={handleToggleSidebar}
        rightSidebarOpen={rightSidebarOpen}
        onToggleRightSidebar={handleToggleRightSidebar}
        onOpenWorkspace={handleOpenWorkspaceDialog}
        onOpenFileDialog={handleOpenFileDialog}
        onNewUntitledTab={handleNewUntitledTab}
        onSaveAsDocument={handleSaveAsCommand}
        onRevealTabInExplorer={handleRevealTabInExplorer}
        onSwitchTabToFolder={handleSwitchTabToFolder}
        onOpenDesktopIntegration={handleOpenDesktopIntegration}
        tabs={tabHeaders}
        activeTabId={activeTabId}
        onSelectTab={handleSelectTab}
        onMoveTab={handleMoveTab}
        onCloseTab={handleCloseTab}
        onCloseOtherTabs={handleCloseOtherTabs}
        onOpenContextMenu={handleOpenContextMenu}
        viewMode={viewMode}
        onChangeViewMode={handleChangeViewMode}
        editorMode={editorMode}
        onToggleEditorMode={isSourceFile ? undefined : handleToggleEditorMode}
        onOpenCommandPalette={handleOpenPalette}
        theme={theme}
        onChangeTheme={setTheme}
        readingWidth={readingWidth}
        onChangeReadingWidth={setReadingWidth}
        fontSize={fontSize}
        onAdjustFontSize={handleAdjustFontSize}
        onResetFontSize={handleResetFontSize}
        onSaveDocument={handleSaveCommand}
        onPrintDocument={handlePrint}
        onExportInteractiveHtml={handleExportInteractiveHtml}
        onOpenFind={handleOpenFind}
        onOpenHistory={handleOpenHistory}
        autoSaveEnabled={autoSaveEnabled}
        onToggleAutoSave={handleToggleAutoSave}
        canReopenClosedTab={canReopenClosedTab}
        onReopenClosedTab={handleReopenClosedTab}
      />

      <div className="emde-main-layout">
        {sidebarOpen && (
          <>
            <LeftSidebar
              width={leftWidth}
              tree={tree}
              activeRelPath={
                activeTab && !activeTab.isUntitled && !activeTab.externalPath
                  ? activeTab.relPath
                  : null
              }
              outline={outline}
              activeOutlineId={activeOutlineId}
              f8Highlights={f8Highlights}
              onOpenFile={handleOpenFileStable}
              onCreateFile={handleCreateFileStable}
              onCreateDir={handleCreateDirStable}
              onRenameEntry={handleRenameEntryStable}
              onDeleteEntry={handleDeleteEntryStable}
              onRevealInExplorer={handleRevealInExplorer}
              onCopyFullPath={handleCopyFullPathFromTree}
              onOpenContextMenu={handleOpenContextMenu}
              onJumpOutline={handleJumpOutline}
              onCycleF8Term={handleCycleF8Term}
              onRemoveF8Term={handleRemoveF8Term}
              onClearAllF8={handleClearAllF8}
            />
            <div
              className="emde-resizer"
              onMouseDown={(e) => startResize("left", e.clientX)}
            />
          </>
        )}

        <main className="emde-editor-pane">
          <FindBar
            open={findOpen}
            query={findQuery}
            matchCount={findMatchCount}
            activeIndex={
              findMatchCount > 0
                ? ((findActiveIdx % findMatchCount) + findMatchCount) % findMatchCount
                : 0
            }
            showReplace={findShowReplace}
            replaceText={replaceText}
            onChangeQuery={handleChangeFindQuery}
            onChangeReplaceText={setReplaceText}
            onToggleReplace={handleToggleFindReplace}
            onPrev={handleFindPrev}
            onNext={handleFindNext}
            onReplaceOne={handleReplaceOne}
            onReplaceAll={handleReplaceAll}
            onClose={handleCloseFind}
          />
          {!activeTab ? (
            <div className="emde-welcome">
              <div className="emde-welcome-brand">
                <img src="/emde-icon.svg" alt="EMDE" className="emde-welcome-logo" />
                <div className="emde-welcome-mark">EMDE</div>
                <div className="emde-welcome-sub">
                  嵌入式 Markdown 编辑器 · 支持拖拽打开文件与目录
                </div>
              </div>
              <div className="emde-welcome-actions">
                <button
                  type="button"
                  className="emde-primary-btn"
                  onClick={handleNewUntitledTab}
                >
                  <FilePlus2 size={14} />
                  <span>新建文档</span>
                  <kbd>{modKey("N")}</kbd>
                </button>
                <button
                  type="button"
                  className="emde-secondary-btn"
                  onClick={() => void handleOpenFileDialog()}
                >
                  <FileText size={14} />
                  <span>打开文件</span>
                  <kbd>{modKey("O")}</kbd>
                </button>
                <button
                  type="button"
                  className="emde-secondary-btn"
                  onClick={handleOpenWorkspaceDialog}
                >
                  <FolderOpen size={14} />
                  <span>打开目录</span>
                </button>
                <button
                  type="button"
                  className="emde-secondary-btn"
                  onClick={handleOpenDesktopIntegration}
                >
                  <MonitorCog size={14} />
                  <span>设为 .md 打开方式</span>
                </button>
              </div>

              {(recent.length > 0 || recentFiles.length > 0) && (
                <div className="emde-welcome-recents">
                  {recentFiles.length > 0 && (
                    <div className="emde-welcome-recent-col">
                      <div className="emde-welcome-recent-head">最近文件</div>
                      {recentFiles.slice(0, 5).map((item) => (
                        <button
                          key={item.absPath}
                          type="button"
                          className="emde-welcome-recent-item"
                          onClick={() => void openAbsFile(item.absPath)}
                          title={item.absPath}
                        >
                          <FileText size={13} className="emde-welcome-recent-icon" />
                          <span className="emde-welcome-recent-name">{item.name}</span>
                          <span className="emde-welcome-recent-path">{item.absPath}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {recent.length > 0 && (
                    <div className="emde-welcome-recent-col">
                      <div className="emde-welcome-recent-head">最近工作区</div>
                      {recent.slice(0, 5).map((wsPath) => {
                        const shortName = wsPath.split("/").pop() || wsPath;
                        return (
                          <button
                            key={wsPath}
                            type="button"
                            className="emde-welcome-recent-item"
                            onClick={() => void switchWorkspace(wsPath, false)}
                            title={wsPath}
                          >
                            <FolderOpen size={13} className="emde-welcome-recent-icon" />
                            <span className="emde-welcome-recent-name">{shortName}</span>
                            <span className="emde-welcome-recent-path">{wsPath}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              <div
                className="emde-document-scroll"
                ref={docScrollRef}
                style={editorMode === "wysiwyg" ? undefined : { display: "none" }}
              >
                <ProseMirrorEditor
                  key={root}
                  active={editorMode === "wysiwyg"}
                  openDocKeys={openDocKeys}
                  docKey={activeTab.isUntitled ? activeTab.id : activeTab.relPath}
                  markdown={activeTab.content}
                  viewMode={viewMode}
                  theme={theme}
                  f8Highlights={f8Highlights}
                  anchorChecks={anchorChecks}
                  onChange={handleDocChange}
                  onOutlineChange={setOutline}
                  onSelectInspector={handleSelectInspector}
                  onToggleF8Term={handleToggleF8Term}
                  onClearAllF8={handleClearAllF8}
                  onOpenContextMenu={handleOpenContextMenu}
                  onPickImage={handlePickImage}
                  onPasteImage={handlePasteImage}
                  onLargeHtmlPasted={handleLargeHtmlPasted}
                  onHexDumpPasted={handleHexDumpPasted}
                  onExtractDiagram={handleExtractDiagram}
                  onOpenLightbox={handleOpenLightbox}
                  onOpenLink={handleOpenMarkdownLink}
                  onOpenSymbolContext={handleOpenSymbolContext}
                  onFindReferences={findReferences}
                  onTrackSymbol={handleTrackSymbolStable}
                  onOpenStructLayout={handleOpenStructLayout}
                  onOpenAnnotationStudio={setAnnotationStudio}
                  onAnnotateImage={handleAnnotateImage}
                  onInspectSvdReg={handleInspectSvdRegister}
                  onAnchorSynced={handleAnchorSynced}
                  onHistoryApplied={dismissUndoToasts}
                  editorRef={editorHandleRef}
                />
              </div>
              {editorMode !== "wysiwyg" && (
                <>
                  {!isSourceFile && <pre className="emde-print-source">{activeTab.content}</pre>}
                  <React.Suspense fallback={null}>
                    <SourceEditor
                      onScroller={setSourceScroller}
                      key={root}
                      docKey={activeTab.isUntitled ? activeTab.id : activeTab.relPath}
                      value={activeTab.content}
                      language={fileLanguage(activeTab.relPath)}
                      histories={histories}
                      wrapped={wrapped}
                      onToggleWrap={toggleWrap}
                      viewMode={viewMode}
                      f8Highlights={f8Highlights}
                      onToggleF8Term={handleToggleF8Term}
                      onClearAllF8={handleClearAllF8}
                      onOpenSymbolContext={handleOpenSymbolContext}
                      onFindReferences={findReferences}
                      onChange={handleDocChange}
                      onOpenContextMenu={handleOpenContextMenu}
                      editorRef={sourceHandleRef}
                    />
                  </React.Suspense>
                </>
              )}
            </>
          )}
        </main>

        {showRightInspector && (
          <div
            className="emde-resizer"
            onMouseDown={(e) => startResize("right", e.clientX)}
          />
        )}

        {shouldMountRightInspector && (
          <React.Suspense fallback={null}>
            <RightInspector
              shell={inspectorShell}
              workbench={inspectorWorkbench}
              callbacks={inspectorCallbacks}
            />
          </React.Suspense>
        )}
      </div>

      <StatusBar
        relPath={activeTab?.relPath ?? null}
        content={activeTab?.content ?? ""}
        dirty={Boolean(activeTab?.dirty)}
        hasWorkspaceConfig={Boolean(workspace?.hasConfig)}
        fontSize={fontSize}
        readingWidth={readingWidth}
        onCycleReadingWidth={handleToggleReadingWidth}
        driftedAnchors={driftedAnchors}
        onFocusDriftAnchor={handleFocusDriftAnchor}
        onSyncDriftAnchor={handleSyncSingleDrift}
        onSyncAllDrifted={handleSyncAllDrifted}
        hasExternalConflict={activeHasExternalConflict}
        onOpenExternalConflict={handleOpenActiveExternalConflict}
        recoveryDraftCount={recoveryDrafts.length}
        onRecoverDrafts={handleRecoverDraftsCommand}
        onDismissRecoveryDrafts={handleDismissRecoveryDrafts}
        engineLabel={engineLabel}
        engineTitle={engineTitle}
        onResetFontSize={handleResetFontSize}
        onMountFolderAsWorkspace={
          !workspace && activeTab?.externalPath ? handleMountActiveFolder : undefined
        }
        logs={logs}
      />

      <CommandPalette
        open={paletteOpen}
        onClose={handleClosePalette}
        commands={paletteCommands}
        outline={outline}
        tree={tree}
        symbols={workspaceSymbols}
        onJumpOutline={handleJumpPaletteOutline}
        onOpenFile={handleOpenFileStable}
        onSelectSymbol={handleSelectPaletteSymbol}
        onSelectSvdRegister={handleInspectSvdRegister}
        onSelectEdaHit={handleSelectPaletteEda}
      />

      {hunkReview && (
        <React.Suspense fallback={null}>
          <HunkReviewModal
            mode={hunkReview}
            onClose={() => setHunkReview(null)}
            onApplyContent={handleApplyHunkMergedContent}
            onKeepLocalExternal={handleKeepLocalExternal}
          />
        </React.Suspense>
      )}

      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />

      {lightboxImage && (
        <React.Suspense fallback={null}>
          <ImageLightbox
            image={lightboxImage}
            theme={theme}
            onClose={() => setLightboxImage(null)}
          />
        </React.Suspense>
      )}

      {annotationStudio && (
        <React.Suspense fallback={null}>
          <AnnotationStudioModal
            request={annotationStudio}
            onClose={() => setAnnotationStudio(null)}
          />
        </React.Suspense>
      )}

      <ToastHost toasts={toasts} onDismiss={dismissToast} />

      {desktopModalOpen && (
        <React.Suspense fallback={null}>
          <DesktopIntegrationModal
            open={desktopModalOpen}
            onClose={() => setDesktopModalOpen(false)}
            onToast={handleDesktopModalToast}
          />
        </React.Suspense>
      )}

      <CloseConfirmModal state={closeConfirm} onCancel={() => setCloseConfirm(null)} />

      {isDragOver && (
        <div className="emde-drop-overlay" aria-hidden="true">
          <div className="emde-drop-card">
            <FolderOpen size={28} />
            <span>松开鼠标以打开文件 / 目录或插入图片</span>
          </div>
        </div>
      )}
    </div>
  );
};
