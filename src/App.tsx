import { fileLanguage, markdownPath } from "@/services/fileLanguage";
import { resolveMarkdownLinkTarget } from "@/utils/linkTarget";
import { projectRequests } from "@/services/codeRequests";
import { prepareMath } from "@/viewers/MathNodeView";
import { readSessions, writeSessions, recentLimit, restoreTabs } from "@/services/session";
import { consumePrefetchedWorkspace } from "@/services/bootWorkspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AnchorCheckResult,
  ClangdStatus,
  ContextMenuAction,
  ContextMenuState,
  EditorMode,
  EngineLogEntry,
  F8HighlightEntry,
  InspectorSelection,
  OpenTab,
  OutlineItem,
  ProjectCompileInfo,
  ProofreadIssue,
  ReadingFontPreset,
  ReadingWidth,
  SymbolSummary,
  ThemeMode,
  ToastItem,
  TreeNode,
  ViewMode,
  WorkspaceDiscovery,
} from "@/types/emde";
import { bridge, isTauriRuntime } from "@/services/bridge";
import { TopBar, type TopBarTab } from "@/layout/TopBar";
import { LeftSidebar } from "@/layout/LeftSidebar";
import type { RightPanelTab } from "@/layout/RightInspector";
import { CommandPalette, type PaletteCommand } from "@/layout/CommandPalette";
import type { HunkReviewMode } from "@/layout/HunkReviewModal";
import { StatusBar } from "@/layout/StatusBar";
import { ToastHost } from "@/layout/ToastHost";
import { ContextMenu } from "@/layout/ContextMenu";
import { FindBar } from "@/layout/FindBar";
import type { LightboxImage } from "@/layout/ImageLightbox";
import {
  ProseMirrorEditor,
  type ProseMirrorEditorHandle,
} from "@/editor/ProseMirrorEditor";
import { SourceEditor, type SourceEditorHandle, type SourceHistories } from "@/editor/SourceEditor";
import {
  refreshCodeSemantics,
  preparePrintSources,
  preparePrintSemantics,
  focusDriftDrawerForAnchor,
  syncAllDriftedCodeBlocks,
  syncSingleDriftAnchor,
} from "@/codeblock/CodeBlockNodeView";
import { F8_PALETTE_SIZE } from "@/codeblock/f8Highlight";
import {
  clearCtrlPeekCache,
  ensureCtrlHoverGlobalTracking,
  invalidateCtrlPeekCache,
  setCtrlPeekActiveAbi,
} from "@/codeblock/ctrlHoverPeek";
import { generateStaticFallbackPng } from "@/viewers/htmlSandboxUtils";
import { modKey } from "@/utils/platform";
import { inputCaretController } from "@/utils/inputCaretController";
import { buildTextEditCore } from "@/utils/contextMenuBuilder";
import { readClipboardSafe, writeClipboardSafe } from "@/utils/copyFeedback";
import {
  disposePinnedPopoversForDoc,
  setActiveTabPopoverKey,
} from "@/utils/tabPopoverStore";
import { nowClock, readNumPref, readPref } from "@/app/appPrefs";
import { buildPaletteCommands } from "@/app/buildPaletteCommands";
import { useSymbolInspector } from "@/app/useSymbolInspector";

const RightInspector = React.lazy(async () => ({
  default: (await import("@/layout/RightInspector")).RightInspector,
}));
const HunkReviewModal = React.lazy(async () => ({ default: (await import("@/layout/HunkReviewModal")).HunkReviewModal }));
const ImageLightbox = React.lazy(async () => ({ default: (await import("@/layout/ImageLightbox")).ImageLightbox }));

export const App: React.FC = () => {
  const [workspace, setWorkspace] = useState<WorkspaceDiscovery | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [rightSidebarOpen, setRightSidebarOpen] = useState(false);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>("context");
  const sidebarBeforeWriteRef = useRef<boolean>(true);
  const rightBeforeWriteRef = useRef<boolean>(false);
  const rightBeforeProofreadRef = useRef<boolean>(false);
  const [leftWidth, setLeftWidth] = useState(248);
  const [rightWidth, setRightWidth] = useState(460);
  const rightPrevWidthRef = useRef<number>(460);

  const [viewMode, setViewMode] = useState<ViewMode>("read");
  const [markdownMode, setEditorMode] = useState<EditorMode>("wysiwyg");
  const [theme, setTheme] = useState<ThemeMode>(() =>
    readPref("emde:theme", "light", ["light", "dark", "sepia"])
  );
  const [fontPreset, setFontPreset] = useState<ReadingFontPreset>(() =>
    readPref("emde:fontPreset", "sans", ["sans", "serif", "mono"])
  );
  const [readingWidth, setReadingWidth] = useState<ReadingWidth>(() =>
    readPref("emde:readingWidth", "standard", ["standard", "wide"])
  );
  const [fontSize, setFontSize] = useState<number>(() =>
    readNumPref("emde:fontSize", 16, 14, 20)
  );

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findShowReplace, setFindShowReplace] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [findMatchCount, setFindMatchCount] = useState(0);
  const [findActiveIdx, setFindActiveIdx] = useState(0);
  const [autoSaveEnabled, setAutoSaveEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("emde:autoSave") !== "false";
    } catch {
      return true;
    }
  });
  const [initialSessions] = useState(readSessions);
  const sessions = useRef(initialSessions);
  const [recent, setRecent] = useState(() => initialSessions.map(s => s.root));
  const writes = useRef(new Map<string, Promise<void>>());
  const loadingWorkspace = useRef(false);
  const booted = useRef(false);
  const positions = useRef(new Map<string, number>());
  const pendingExternal = useRef(new Map<string, string>());
  const lastDiskMtimeRef = useRef<Map<string, number>>(new Map());

  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const [selection, setSelection] = useState<InspectorSelection>({ kind: "none" });
  const [f8Highlights, setF8Highlights] = useState<F8HighlightEntry[]>([]);
  const [proofreadIssues, setProofreadIssues] = useState<ProofreadIssue[]>([]);
  const [anchorChecks, setAnchorChecks] = useState<AnchorCheckResult[]>([]);
  const tabsRef = useRef<OpenTab[]>(tabs);
  tabsRef.current = tabs;
  const treeRef = useRef<TreeNode[]>(tree);
  treeRef.current = tree;
  const [hunkReview, setHunkReview] = useState<HunkReviewMode>(null);
  const [workspaceSymbols, setWorkspaceSymbols] = useState<SymbolSummary[]>([]);
  const [compileInfo, setCompileInfo] = useState<ProjectCompileInfo | null>(null);
  const [engineStatus, setEngineStatus] = useState<ClangdStatus | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [logs, setLogs] = useState<EngineLogEntry[]>(() => [
    {
      id: "boot-1",
      time: nowClock(),
      source: "core",
      message: isTauriRuntime() ? "Tauri v2 就绪" : "Web 预览就绪",
    },
  ]);

  const editorHandleRef = useRef<ProseMirrorEditorHandle | null>(null);
  const sourceHandleRef = useRef<SourceEditorHandle | null>(null);
  const [sourceScroller, setSourceScroller] = useState<HTMLElement | null>(null);
  const docScrollRef = useRef<HTMLDivElement | null>(null);
  const customThemeInputRef = useRef<HTMLInputElement | null>(null);
  const outlineLockUntilRef = useRef<number>(0);
  const lastLoggedEngineKeyRef = useRef<string>("");

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || null,
    [tabs, activeTabId]
  );
  const isSourceFile = !!activeTab && !markdownPath.test(activeTab.relPath);
  const editorMode = isSourceFile ? "source" : markdownMode;
  const [wrappedFiles, setWrappedFiles] = useState(() => new Set<string>());
  const wrapped = !!activeTabId && wrappedFiles.has(activeTabId);
  const toggleWrap = useCallback(() => {
    if (!activeTabId) return;
    setWrappedFiles(prev => {
      const next = new Set(prev);
      if (next.has(activeTabId)) next.delete(activeTabId);
      else next.add(activeTabId);
      return next;
    });
  }, [activeTabId]);

  const activeTabRef = useRef<OpenTab | null>(activeTab);
  activeTabRef.current = activeTab;
  const activeTabIdRef = useRef<string | null>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const themeRef = useRef<ThemeMode>(theme);
  themeRef.current = theme;
  const paletteOpenRef = useRef<boolean>(paletteOpen);
  paletteOpenRef.current = paletteOpen;
  const windowRevealedRef = useRef<boolean>(false);
  const symbolsLoadedRootRef = useRef<string | null>(null);
  const symbolsDirtyRef = useRef<boolean>(false);
  const symbolsLoadingRef = useRef<boolean>(false);

  const revealWindowOnce = useCallback(() => {
    if (windowRevealedRef.current) return;
    windowRevealedRef.current = true;
    requestAnimationFrame(() => {
      void bridge.revealMainWindow(themeRef.current);
    });
  }, []);

  // Guarantee prompt native window reveal even if there is no saved workspace or disk is slow,
  // and warm the lazy RightInspector chunk during idle time after first paint.
  useEffect(() => {
    const revealTimer = window.setTimeout(revealWindowOnce, 180);
    const prefetchChunks = () => {
      void import("@/layout/RightInspector");
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const idleId = w.requestIdleCallback
      ? w.requestIdleCallback(prefetchChunks, { timeout: 1200 })
      : window.setTimeout(prefetchChunks, 600);
    return () => {
      window.clearTimeout(revealTimer);
      if (w.cancelIdleCallback) w.cancelIdleCallback(idleId);
      else window.clearTimeout(idleId);
    };
  }, [revealWindowOnce]);

  useEffect(() => {
    const media = window.matchMedia("print");
    const before = () => { preparePrintSources(true); sourceHandleRef.current?.setPrint(true); };
    const after = () => { preparePrintSources(false); sourceHandleRef.current?.setPrint(false); };
    const change = () => media.matches ? before() : after();
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    media.addEventListener("change", change);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
      media.removeEventListener("change", change);
    };
  }, []);

  // Mount global smooth tri-state input caret engine (EN Blue / ZH Red / CAPS Green + Insert Block)
  useEffect(() => {
    return inputCaretController.mount();
  }, []);

  // Global native-menu eliminator: NEVER let Chromium/WebView2 dark default context menu leak anywhere!
  // Specialized surfaces call `e.preventDefault()` first; everything else falls through here to either
  // an EMDE text-input/selection menu or silent suppression.
  useEffect(() => {
    const onGlobalContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      e.preventDefault();

      const target = e.target as HTMLElement | null;
      const editable = target?.closest<HTMLInputElement | HTMLTextAreaElement>(
        "input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']):not([type='button']):not([type='submit']), textarea"
      );
      if (editable && !editable.disabled && !editable.readOnly) {
        const start = editable.selectionStart ?? 0;
        const end = editable.selectionEnd ?? 0;
        const hasSelection = end > start;
        const selected = hasSelection ? editable.value.slice(start, end) : "";
        const commitValue = (nextVal: string, nextPos: number) => {
          const proto =
            editable.tagName === "TEXTAREA"
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc?.set) desc.set.call(editable, nextVal);
          else editable.value = nextVal;
          editable.setSelectionRange(nextPos, nextPos);
          editable.dispatchEvent(new Event("input", { bubbles: true }));
          editable.focus();
        };
        setContextMenu({
          x: e.clientX,
          y: e.clientY,
          items: buildTextEditCore({
            hasSelection,
            onCut: () => {
              if (!hasSelection) return;
              writeClipboardSafe(selected);
              const next = editable.value.slice(0, start) + editable.value.slice(end);
              commitValue(next, start);
            },
            onCopy: () => {
              if (hasSelection) writeClipboardSafe(selected);
              editable.focus();
            },
            onPaste: () => {
              void readClipboardSafe().then((clip) => {
                if (!clip) return;
                const s = editable.selectionStart ?? start;
                const en = editable.selectionEnd ?? end;
                const next = editable.value.slice(0, s) + clip + editable.value.slice(en);
                commitValue(next, s + clip.length);
              });
            },
            onSelectAll: () => {
              editable.focus();
              editable.select();
            },
          }),
        });
        return;
      }

      const sel = window.getSelection();
      const selText = sel?.toString() ?? "";
      if (sel && sel.rangeCount > 0 && selText.trim().length > 0 && target) {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        const hitNearSelection =
          sel.containsNode(target, true) ||
          (rect.width > 0 &&
            rect.height > 0 &&
            e.clientX >= rect.left - 8 &&
            e.clientX <= rect.right + 8 &&
            e.clientY >= rect.top - 8 &&
            e.clientY <= rect.bottom + 8);
        if (hitNearSelection) {
          setContextMenu({
            x: e.clientX,
            y: e.clientY,
            items: [
              {
                id: "global-copy",
                label: "复制",
                shortcut: "Ctrl+C",
                run: () => writeClipboardSafe(selText),
              },
            ],
          });
          return;
        }
      }

      setContextMenu(null);
    };
    window.addEventListener("contextmenu", onGlobalContextMenu);
    return () => window.removeEventListener("contextmenu", onGlobalContextMenu);
  }, []);

  // Track Ctrl/Meta held state & pointer coordinates globally (capture phase) so BOTH:
  // (a) hover first -> press Ctrl, and (b) hold Ctrl first -> move mouse onto/across symbols
  // work instantaneously across Prose, CodeBlocks & RightInspector.
  useEffect(() => {
    ensureCtrlHoverGlobalTracking();
  }, []);

  // Immediately clear smooth caret overlay and isolate per-tab pinned popovers on tab / mode switch
  useEffect(() => {
    inputCaretController.hide();
    setActiveTabPopoverKey(activeTabId && viewMode !== "write" ? `${activeTabId}::${editorMode}` : "");
  }, [activeTabId, editorMode, viewMode]);

  const pushLog = useCallback((source: string, message: string) => {
    setLogs((prev) => [
      ...prev.slice(-40),
      { id: `${Date.now()}-${Math.random()}`, time: nowClock(), source, message },
    ]);
  }, []);

  const pushToast = useCallback(
    (
      message: string,
      opts?: {
        actionLabel?: string;
        onAction?: () => void;
        tone?: ToastItem["tone"];
        ms?: number;
        dismissOnUndo?: boolean;
      }
    ) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [
        ...prev.slice(-3),
        {
          id,
          message,
          actionLabel: opts?.actionLabel,
          onAction: opts?.onAction,
          tone: opts?.tone || "info",
          dismissOnUndo: opts?.dismissOnUndo,
        },
      ]);
      const delay = opts?.ms ?? (opts?.actionLabel ? 7500 : 2400);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, delay);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const dismissUndoToasts = useCallback(() => {
    setToasts((prev) => (prev.some((t) => t.dismissOnUndo) ? prev.filter((t) => !t.dismissOnUndo) : prev));
  }, []);

  useEffect(() => {
    dismissUndoToasts();
  }, [activeTabId, dismissUndoToasts]);

  // Apply reading theme, font preset, width, and font size to <html> and native window backdrop
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.setAttribute("data-font-preset", fontPreset);
    root.setAttribute("data-reading-width", readingWidth);
    root.style.setProperty("--emde-doc-font-size", `${fontSize}px`);
    root.style.setProperty("--emde-code-font-size", `${Math.max(13, fontSize - 1.5)}px`);
    root.style.backgroundColor =
      theme === "dark" ? "#14171d" : theme === "sepia" ? "#ede6d9" : "#f7f8fa";
    void bridge.setWindowTheme(theme);
    try {
      localStorage.setItem("emde:theme", theme);
      localStorage.setItem("emde:fontPreset", fontPreset);
      localStorage.setItem("emde:readingWidth", readingWidth);
      localStorage.setItem("emde:fontSize", String(fontSize));
    } catch {
      // ignore
    }
  }, [theme, fontPreset, readingWidth, fontSize]);

  // Three-state view mode transitions:
  // - Focus Write collapses both sidebars & restores them on exit.
  // - Proofread opens the right workbench & restores prior state on return to Read.
  const handleChangeViewMode = useCallback(
    (nextMode: ViewMode) => {
      if (nextMode === "write" && viewMode !== "write") {
        sidebarBeforeWriteRef.current = sidebarOpen;
        rightBeforeWriteRef.current =
          viewMode === "proofread" ? rightBeforeProofreadRef.current : rightSidebarOpen;
        setSidebarOpen(false);
        setRightSidebarOpen(false);
      } else if (nextMode !== "write" && viewMode === "write") {
        setSidebarOpen(sidebarBeforeWriteRef.current);
        if (nextMode === "proofread") {
          rightBeforeProofreadRef.current = rightBeforeWriteRef.current;
          setRightSidebarOpen(true);
        } else {
          setRightSidebarOpen(rightBeforeWriteRef.current);
        }
      } else if (nextMode === "proofread" && viewMode !== "proofread") {
        rightBeforeProofreadRef.current = rightSidebarOpen;
        setRightSidebarOpen(true);
      } else if (nextMode === "read" && viewMode === "proofread") {
        setRightSidebarOpen(rightBeforeProofreadRef.current);
      }
      setViewMode(nextMode);
    },
    [viewMode, sidebarOpen, rightSidebarOpen]
  );

  const refreshEngineStatus = useCallback(async () => {
    try {
      const st = await bridge.getCodeEngineStatus();
      setEngineStatus(st);
      const key = `${st.mode}:${st.available}:${st.running}:${st.binaryPath ?? ""}`;
      if (key !== lastLoggedEngineKeyRef.current) {
        lastLoggedEngineKeyRef.current = key;
        pushLog(
          "code",
          st.binaryPath ? `${st.message} · ${st.binaryPath}` : st.message
        );
      }
    } catch {
      // ignore probe errors
    }
  }, [pushLog]);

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
    handleClearContext,
    handleOpenStructLayout,
    resetForWorkspaceSwitch,
  } = useSymbolInspector({
    viewMode,
    selection,
    sourceFile: isSourceFile ? activeTab : null,
    setSelection,
    rightPanelTab,
    engineStatus,
    tabsRef,
    treeRef,
    setViewMode,
    setRightPanelTab,
    setRightSidebarOpen,
    onChangeViewMode: handleChangeViewMode,
    refreshEngineStatus,
    pushToast,
  });

  useEffect(() => {
    if (editorMode === "source" || !activeTabId) {
      setOutline([]);
      setActiveOutlineId(null);
    }
    if (isSourceFile) {
      setAnchorChecks([]);
      setProofreadIssues([]);
    }
    setSelection({ kind: "none" });
  }, [activeTabId, editorMode, isSourceFile]);

  // Outline scroll-spy
  useEffect(() => {
    const container = docScrollRef.current;
    if (!container || editorMode !== "wysiwyg" || outline.length === 0) return;

    let rafId = 0;
    // Read live positions so zoom, fonts and preview reflow need no offset invalidation.
    const selector = ".ProseMirror :is(h1,h2,h3,h4,h5,h6)";
    let headings = container.querySelectorAll<HTMLElement>(selector);
    const syncActiveHeading = () => {
      rafId = 0;
      if (Date.now() < outlineLockUntilRef.current) return;
      const topEdge = container.getBoundingClientRect().top + 96;
      let lo = 0;
      let hi = headings.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (!headings[mid].isConnected) {
          // A PM decoration may replace DOM even when title and position are unchanged.
          headings = container.querySelectorAll(selector);
          lo = 0;
          hi = headings.length;
          continue;
        }
        if (headings[mid].getBoundingClientRect().top <= topEdge) lo = mid + 1;
        else hi = mid;
      }
      const activeIdx = Math.max(0, lo - 1);
      const item = outline[activeIdx];
      if (item) setActiveOutlineId(item.id);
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
  }, [outline, editorMode, activeTab?.relPath]);

  // Sidebar drag resize
  const startResize = useCallback(
    (side: "left" | "right", startX: number) => {
      const startW = side === "left" ? leftWidth : rightWidth;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const onMove = (ev: MouseEvent) => {
        const delta = ev.clientX - startX;
        if (side === "left") {
          setLeftWidth(Math.max(200, Math.min(380, startW + delta)));
        } else {
          setRightWidth(Math.max(340, Math.min(680, startW - delta)));
        }
      };

      const onUp = () => {
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [leftWidth, rightWidth]
  );

  const openFile = useCallback(
    async (relPath: string) => {
      const existing = tabsRef.current.find((t) => t.relPath === relPath);
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      try {
        const content = await bridge.readMarkdownFile(relPath);
        if (markdownPath.test(relPath)) await prepareMath(content);
        const name = relPath.split("/").pop() || relPath;
        const tab: OpenTab = {
          id: relPath,
          relPath,
          name,
          content,
          savedContent: content,
          dirty: false,
        };
        setTabs((prev) => (prev.some((t) => t.relPath === relPath) ? prev : [...prev, tab]));
        setActiveTabId(tab.id);
        setSelection({ kind: "none" });
        pushLog("fs", `打开 ${relPath}`);
      } catch (err) {
        pushToast(`无法打开：${String(err)}`, { tone: "warning" });
      }
    },
    [pushLog, pushToast]
  );

  const loadWorkspacePath = useCallback(
    async (path: string, quiet = false) => {
      if (loadingWorkspace.current) return false;
      loadingWorkspace.current = true;
      try {
        if (writes.current.size) await Promise.all(writes.current.values());
        const savedHint = sessions.current.find((s) => s.root === path);
        const prefetched = consumePrefetchedWorkspace(path);
        const bundle = prefetched
          ? await prefetched
          : await bridge.openWorkspaceBundle(
              path,
              savedHint ? savedHint.tabs.map((t) => t.path) : [],
              savedHint ? savedHint.tabs.length !== 0 : true
            );
        const discovery = bundle.discovery;
        const root = discovery.workspaceRoot;
        const nodes = bundle.tree;
        const saved = sessions.current.find((s) => s.root === root);
        const restored = await restoreTabs(
          nodes,
          saved,
          (p) => bridge.readMarkdownFile(p),
          bundle.files
        );
        if (restored.active && markdownPath.test(restored.active)) {
          await prepareMath(restored.tabs.find((tab) => tab.id === restored.active)?.content ?? "");
        }
        setWrappedFiles(new Set());
        clearCtrlPeekCache();
        setAnchorChecks([]);
        positions.current = new Map(saved?.tabs.map((t) => [t.path, t.ratio]));
        resetForWorkspaceSwitch();
        setSelection({ kind: "none" });
        symbolsLoadedRootRef.current = null;
        symbolsDirtyRef.current = false;
        setWorkspaceSymbols([]);
        setCompileInfo(null);
        setOutline([]);
        setProofreadIssues([]);
        setHunkReview(null);
        lastDiskMtimeRef.current.clear();
        pendingExternal.current.clear();
        setWorkspace(discovery);
        setTree(nodes);
        setTabs(restored.tabs);
        setActiveTabId(restored.active);
        setRecent((prev) => [root, ...prev.filter((p) => p !== root)].slice(0, recentLimit));
        pushLog("ws", root);
        return true;
      } catch (err) {
        if (!quiet) pushToast(`打开失败：${String(err)}`, { tone: "warning" });
        else {
          sessions.current = sessions.current.filter((s) => s.root !== path);
          writeSessions(sessions.current);
          setRecent((prev) => prev.filter((p) => p !== path));
        }
        return false;
      } finally {
        loadingWorkspace.current = false;
      }
    },
    [pushLog, pushToast, resetForWorkspaceSwitch]
  );

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void (async () => {
      try {
        for (const session of initialSessions) {
          if (await loadWorkspacePath(session.root, true)) return;
        }
        if (!isTauriRuntime()) await loadWorkspacePath("/demo-workspace", true);
      } finally {
        revealWindowOnce();
      }
    })();
  }, [initialSessions, loadWorkspacePath, revealWindowOnce]);

  // Keep document bodies out of the session and avoid storage writes on every keystroke.
  const tabKeys = JSON.stringify(tabs.map(tab => tab.relPath));
  const root = workspace?.workspaceRoot;
  const histories = useMemo<SourceHistories>(() => new Map(), [root]);
  useEffect(() => {
    const open = new Set<string>(JSON.parse(tabKeys));
    for (const path of histories.keys()) if (!open.has(path)) histories.delete(path);
  }, [tabKeys, histories]);
  useEffect(() => {
    if (!root) return;
    const paths: string[] = JSON.parse(tabKeys);
    const save = () => {
      const tabs = paths.map(path => ({ path, ratio: positions.current.get(path) ?? 0 }));
      sessions.current = [{ root, tabs, active: activeTabId },
        ...sessions.current.filter(s => s.root !== root)].slice(0, recentLimit);
      writeSessions(sessions.current);
    };
    save();
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [root, tabKeys, activeTabId]);

  useEffect(() => {
    if (!root || !activeTabId) return;
    const host = editorMode === "wysiwyg" ? docScrollRef.current : sourceScroller;
    if (!host) return;
    const ratio = positions.current.get(activeTabId) ?? 0;
    let expectedScrollTop: number | null = null;
    let lastScrollHeight = host.scrollHeight;
    let settleActive = editorMode === "wysiwyg" && ratio > 0;
    const restore = () => {
      const target = Math.max(0, host.scrollHeight - host.clientHeight) * ratio;
      expectedScrollTop = target;
      lastScrollHeight = host.scrollHeight;
      host.scrollTop = target;
    };
    let timer: number | undefined;
    let settleTimer: number | undefined;
    let ro: ResizeObserver | null = null;
    const stopSettle = () => {
      settleActive = false;
      ro?.disconnect();
      ro = null;
      window.clearTimeout(settleTimer);
    };
    const record = () => {
      if (expectedScrollTop !== null && Math.abs(host.scrollTop - expectedScrollTop) <= 2) {
        expectedScrollTop = null;
        return;
      }
      expectedScrollTop = null;
      if (settleActive) stopSettle();
      const max = host.scrollHeight - host.clientHeight;
      if (max <= 0) return;
      const value = Math.min(1, Math.max(0, host.scrollTop / max));
      positions.current.set(activeTabId, value);
      const tab = sessions.current.find(s => s.root === root)?.tabs.find(t => t.path === activeTabId);
      if (tab) tab.ratio = value;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => writeSessions(sessions.current), 160);
    };
    // StrictMode may rebuild the editor DOM before the first paint. Ignore those resets.
    const frame = requestAnimationFrame(() => {
      restore();
      host.addEventListener("scroll", record, { passive: true });
      if (settleActive && typeof ResizeObserver !== "undefined" && host.firstElementChild) {
        ro = new ResizeObserver(() => {
          if (!settleActive || host.scrollHeight === lastScrollHeight) return;
          restore();
        });
        ro.observe(host.firstElementChild);
        settleTimer = window.setTimeout(stopSettle, 750);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      stopSettle();
      window.clearTimeout(timer);
      host.removeEventListener("scroll", record);
      writeSessions(sessions.current);
    };
  }, [root, activeTabId, editorMode, sourceScroller]);

  useEffect(() => {
    setF8Highlights([]);
    if (!activeTabId) return;
    let cancelled = false;
    void bridge.loadF8Highlights(activeTabId).then(items => {
      if (!cancelled) setF8Highlights(items);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [root, activeTabId]);

  const proofreadSeq = useRef(0);
  const runProofread = useCallback(async () => {
    const seq = ++proofreadSeq.current;
    if (!activeTab || isSourceFile) {
      setProofreadIssues([]);
      return;
    }
    try {
      const issues = await bridge.runProofreadScan(activeTab.relPath, activeTab.content);
      if (seq !== proofreadSeq.current) return;
      setProofreadIssues(issues);
      pushLog("check", `${issues.length} 项`);
    } catch {
      if (seq === proofreadSeq.current) setProofreadIssues([]);
    }
  }, [activeTab?.content, activeTab?.relPath, root, pushLog]);

  useEffect(() => {
    if (viewMode !== "proofread") return;
    const timer = window.setTimeout(runProofread, 150);
    return () => {
      ++proofreadSeq.current;
      window.clearTimeout(timer);
    };
  }, [viewMode, activeTab?.relPath, activeTab?.content, runProofread]);

  const switchWorkspace = useCallback(
    (path: string, quiet: boolean) => {
      if (path === root) return;
      if (activeTabRef.current?.dirty || tabsRef.current.some((tab) => tab.dirty)) {
        pushToast("有未保存的文档", { tone: "warning" });
        return;
      }
      return loadWorkspacePath(path, quiet);
    },
    [root, pushToast, loadWorkspacePath]
  );

  const handleOpenWorkspaceDialog = useCallback(async () => {
    const selected = await bridge.openWorkspaceDialog();
    if (selected) await switchWorkspace(selected, false);
  }, [switchWorkspace]);

  const handleCreateFile = useCallback(
    async (relPath: string) => {
      try {
        const title = relPath.split("/").pop()?.replace(/\.md$/i, "") || "未命名";
        await bridge.createMarkdownFile(relPath, `# ${title}\n\n`);
        const nodes = await bridge.listWorkspaceTree();
        setTree(nodes);
        await openFile(relPath);
      } catch (err) {
        pushToast(`新建失败：${String(err)}`, { tone: "warning" });
      }
    },
    [openFile, pushToast]
  );

  const handleCreateDir = useCallback(
    async (relPath: string) => {
      try {
        await bridge.createDir(relPath);
        const nodes = await bridge.listWorkspaceTree();
        setTree(nodes);
        pushLog("fs", `新建目录 ${relPath}`);
      } catch (err) {
        pushToast(`新建目录失败：${String(err)}`, { tone: "warning" });
      }
    },
    [pushToast, pushLog]
  );

  const handleRenameEntry = useCallback(
    async (oldRelPath: string, newRelPath: string) => {
      try {
        await bridge.renameEntry(oldRelPath, newRelPath);
        const nodes = await bridge.listWorkspaceTree();
        setTree(nodes);
        const prefix = `${oldRelPath}/`;
        for (const [path, value] of [...positions.current]) {
          if (path === oldRelPath || path.startsWith(prefix)) {
            positions.current.delete(path);
            positions.current.set(newRelPath + path.slice(oldRelPath.length), value);
          }
        }
        setTabs((prev) =>
          prev.map((t) => {
            if (t.relPath === oldRelPath) {
              const name = newRelPath.split("/").pop() || newRelPath;
              return { ...t, id: newRelPath, relPath: newRelPath, name };
            }
            if (t.relPath.startsWith(prefix)) {
              const nextPath = `${newRelPath}/${t.relPath.slice(prefix.length)}`;
              const name = nextPath.split("/").pop() || nextPath;
              return { ...t, id: nextPath, relPath: nextPath, name };
            }
            return t;
          })
        );
        setActiveTabId((prev) => {
          if (prev === oldRelPath) return newRelPath;
          if (prev && prev.startsWith(prefix)) return `${newRelPath}/${prev.slice(prefix.length)}`;
          return prev;
        });
        pushLog("fs", `重命名 ${oldRelPath} -> ${newRelPath}`);
      } catch (err) {
        pushToast(`重命名失败：${String(err)}`, { tone: "warning" });
      }
    },
    [pushToast, pushLog]
  );

  const handleDeleteEntry = useCallback(
    async (relPath: string, _isDir: boolean) => {
      try {
        await bridge.deleteEntry(relPath);
        const nodes = await bridge.listWorkspaceTree();
        setTree(nodes);
        const prefix = `${relPath}/`;
        setTabs((prev) => {
          const next = prev.filter((t) => t.relPath !== relPath && !t.relPath.startsWith(prefix));
          setActiveTabId((cur) => {
            if (cur === relPath || (cur && cur.startsWith(prefix))) {
              return next.length > 0 ? next[next.length - 1].id : null;
            }
            return cur;
          });
          return next;
        });
        pushToast(`已删除 ${relPath}`, { tone: "info", ms: 2200 });
        pushLog("fs", `删除 ${relPath}`);
      } catch (err) {
        pushToast(`删除失败：${String(err)}`, { tone: "warning" });
      }
    },
    [pushToast, pushLog]
  );

  useEffect(() => clearCtrlPeekCache(), [root, activeTabId]);

  const handleDocChange = useCallback(
    (nextContent: string) => {
      if (!activeTabId) return;
      invalidateCtrlPeekCache();
      const tab = activeTabRef.current;
      if (tab?.id === activeTabId) activeTabRef.current = { ...tab, content: nextContent, dirty: nextContent !== tab.savedContent };
      setTabs((prev) =>
        prev.map((t) =>
          t.id === activeTabId
            ? { ...t, content: nextContent, dirty: nextContent !== t.savedContent }
            : t
        )
      );
    },
    [activeTabId]
  );

  const currentWorkspace = useRef(workspace);
  currentWorkspace.current = workspace;
  const handleSave = useCallback(
    async (silent = false) => {
      const tab = activeTabRef.current;
      if (!tab || loadingWorkspace.current) return;
      const path = tab.relPath;
      const previous = writes.current.get(path);
      const write = async () => {
        if (currentWorkspace.current !== workspace) return;
        await bridge.writeMarkdownFile(path, tab.content);
        const st = await bridge.statFile(path).catch(() => null);
        if (currentWorkspace.current !== workspace) return;
        pendingExternal.current.delete(path);
        if (st?.exists) lastDiskMtimeRef.current.set(path, st.mtimeMs);
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id ? { ...t, savedContent: tab.content, dirty: t.content !== tab.content } : t
          )
        );
        if (!silent) {
          pushToast(`已保存 ${tab.name}`, { tone: "success", ms: 1800 });
        }
        pushLog("fs", `${silent ? "自动保存" : "保存"} ${path}`);
      };
      const pending = previous ? previous.then(write, write) : write();
      writes.current.set(path, pending);
      try {
        await pending;
      } catch (err) {
        if (!silent) pushToast(`保存失败：${String(err)}`, { tone: "warning" });
      } finally {
        if (writes.current.get(path) === pending) writes.current.delete(path);
      }
    },
    [workspace, pushToast, pushLog]
  );

  // Quiet background auto-save (2.5s debounce) + unsaved window close protection
  useEffect(() => {
    try {
      localStorage.setItem("emde:autoSave", String(autoSaveEnabled));
    } catch {
      // ignore
    }
  }, [autoSaveEnabled]);

  useEffect(() => {
    if (!autoSaveEnabled || !activeTab || !activeTab.dirty) return;
    const timer = window.setTimeout(() => {
      const latest = activeTabRef.current;
      // Completion of an older write changes savedContent, not the edit
      // that started this timer. Object identity would skip that autosave.
      if (latest?.dirty && !pendingExternal.current.has(latest.id) && latest.id === activeTab.id && latest.content === activeTab.content) {
        void handleSave(true);
      }
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [autoSaveEnabled, activeTab?.id, activeTab?.content, activeTab?.dirty, handleSave]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (activeTabRef.current?.dirty || tabsRef.current.some((t) => t.dirty)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // Watcher events and polling share conflict handling. Never apply an older
  // toast's snapshot to whichever tab happens to be active when it is clicked.
  const receiveExternal = useCallback((tab: OpenTab, fresh: string) => {
    const path = tab.relPath;
    if (writes.current.has(path) || fresh === tab.content || fresh === tab.savedContent) return;
    if (!tab.dirty) {
      void bridge.recordDocSnapshot(path, tab.content, "external");
      setTabs(prev => prev.map(t => t === tab ? { ...t, content: fresh, savedContent: fresh } : t));
      pushLog("watch", "热更新 " + path);
      return;
    }
    if (pendingExternal.current.get(path) === fresh) return;
    pendingExternal.current.set(path, fresh);
    void bridge.recordDocSnapshot(path, fresh, "external");
    pushToast(tab.name + " 已在外部修改", {
      tone: "warning", actionLabel: "按块审查", ms: 9000,
      onAction: () => {
        const current = tabsRef.current.find(t => t.id === tab.id);
        const diskContent = pendingExternal.current.get(path);
        if (!current || diskContent === undefined) return;
        setActiveTabId(tab.id);
        setHunkReview({ kind: "external", docRelPath: path, localContent: current.content, diskContent });
      },
    });
  }, [pushLog, pushToast]);

  // Reader-first external file hot-reload: silently updates clean active doc when disk changes
  useEffect(() => {
    if (!activeTab) return;
    let cancelled = false;

    const checkExternalUpdate = async () => {
      const activeTab = activeTabRef.current;
      if (!activeTab) return;
      try {
        const st = await bridge.statFile(activeTab.relPath);
        if (cancelled || activeTabRef.current !== activeTab || !st.exists || st.mtimeMs === 0) return;
        const known = lastDiskMtimeRef.current.get(activeTab.relPath);
        if (known === undefined) {
          lastDiskMtimeRef.current.set(activeTab.relPath, st.mtimeMs);
          return;
        }
        if (st.mtimeMs > known) {
          const fresh = await bridge.readMarkdownFile(activeTab.relPath);
          if (cancelled || activeTabRef.current !== activeTab) return;
          lastDiskMtimeRef.current.set(activeTab.relPath, st.mtimeMs);
          receiveExternal(activeTab, fresh);
        }
      } catch {
        // ignore transient stat errors
      }
    };

    void checkExternalUpdate();
    const onFocus = () => {
      void checkExternalUpdate();
      if (isTauriRuntime()) {
        void bridge.listWorkspaceTree().then(setTree).catch(() => {});
      }
    };
    window.addEventListener("focus", onFocus);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void checkExternalUpdate();
      }
    }, 3000);

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(interval);
    };
  }, [root, activeTab?.id, activeTab?.relPath, receiveExternal]);

  // Sync live ABI with Ctrl+Hover quick peek pill (auto-invalidates cached struct sizes/offsets on ABI change)
  useEffect(() => {
    setCtrlPeekActiveAbi(activeAbi);
  }, [activeAbi]);

  const refreshWorkspaceSymbols = useCallback(async (force = false) => {
    const ws = currentWorkspace.current;
    if (!ws?.hasConfig) return;
    const wsRoot = ws.workspaceRoot;
    if (
      !force &&
      symbolsLoadedRootRef.current === wsRoot &&
      !symbolsDirtyRef.current
    ) {
      return;
    }
    if (symbolsLoadingRef.current) return;
    symbolsLoadingRef.current = true;
    try {
      const items = await bridge.listWorkspaceSymbols();
      if (currentWorkspace.current?.workspaceRoot === wsRoot) {
        symbolsLoadedRootRef.current = wsRoot;
        symbolsDirtyRef.current = false;
        setWorkspaceSymbols(items);
      }
    } catch {
      // ignore transient scan errors
    } finally {
      symbolsLoadingRef.current = false;
    }
  }, []);

  // Load workspace symbols on demand when CommandPalette opens (or if source changed while closed)
  useEffect(() => {
    if (paletteOpen) {
      void refreshWorkspaceSymbols();
    }
  }, [paletteOpen, refreshWorkspaceSymbols]);

  // Phase 2: Sync default ABI from workspace.json & warm engine/compile-db lazily after first paint
  useEffect(() => {
    if (!workspace) return;
    let disposed = false;
    lastLoggedEngineKeyRef.current = "";
    clearCtrlPeekCache();
    const abiCfg = workspace.config.hardware?.defaultAbi;
    if (abiCfg) {
      setActiveAbi({
        pointerBits: abiCfg.pointerBits >= 64 ? 64 : 32,
        endian: abiCfg.endian === "big" ? "big" : "little",
        pack: null,
      });
    }
    // Defer engine probe & compile-db check off the first-paint critical frame
    const warmTimer = window.setTimeout(() => {
      if (disposed) return;
      void refreshEngineStatus();
      if (workspace.hasConfig) {
        void bridge
          .ensureCodeProject(false)
          .then((info) => {
            if (disposed) return;
            setCompileInfo(info);
            if (info.sourceKind !== "none") {
              pushLog(
                "code",
                `${info.sourceKind} (${info.targetTriple}, ${info.fileCount} files)`
              );
            }
          })
          .catch(() => {});
      }
    }, 60);

    // Warm Ctrl+K symbol index gently on idle well after startup so cold start stays zero-scan
    let symbolWarmTimer: number | undefined;
    if (workspace.hasConfig) {
      symbolWarmTimer = window.setTimeout(() => {
        if (!disposed) void refreshWorkspaceSymbols();
      }, 2200);
    }

    return () => {
      disposed = true;
      window.clearTimeout(warmTimer);
      if (symbolWarmTimer !== undefined) window.clearTimeout(symbolWarmTimer);
    };
  }, [workspace, pushLog, refreshEngineStatus, refreshWorkspaceSymbols]);

  useEffect(() => {
    const onDirty = () => {
      if (engineStatus?.mode !== "clangd") {
        void refreshEngineStatus();
      }
    };
    window.addEventListener("emde:engine-status-dirty", onDirty);
    return () => window.removeEventListener("emde:engine-status-dirty", onDirty);
  }, [engineStatus?.mode, refreshEngineStatus]);

  // Phase 2: Check source anchors (`<!-- emde:src=... -->`) for live drift status
  const anchorSeq = useRef(0);
  const refreshAnchors = useCallback(async () => {
    const seq = ++anchorSeq.current;
    if (!activeTab || isSourceFile) {
      setAnchorChecks([]);
      return;
    }
    try {
      const checks = await bridge.checkDocAnchors(activeTab.relPath, activeTab.content);
      if (seq === anchorSeq.current) setAnchorChecks(prev => !prev.length && !checks.length ? prev : checks);
    } catch {
      if (seq === anchorSeq.current) setAnchorChecks([]);
    }
  }, [root, activeTab?.relPath, activeTab?.content]);
  const refreshAnchorsRef = useRef(refreshAnchors);
  refreshAnchorsRef.current = refreshAnchors;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshAnchors();
    }, 180);
    return () => {
      ++anchorSeq.current;
      window.clearTimeout(timer);
    };
  }, [refreshAnchors]);

  // Phase 2: Subscribe to Rust `notify` filesystem watcher events (source drift + external doc edits)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    if (!root) return;
    void bridge
      .onWorkspaceFsChange((ev) => {
        if (!active) return;
        const activeTab = activeTabRef.current;
        if (ev.sourcePaths.length > 0) {
          projectRequests.clear();
          clearCtrlPeekCache();
          refreshCodeSemantics();
          sourceHandleRef.current?.refreshSemantics();
          pushLog("watch", `源码变更: ${ev.sourcePaths.join(", ")}`);
          void refreshAnchorsRef.current();
          symbolsDirtyRef.current = true;
          if (paletteOpenRef.current) {
            void refreshWorkspaceSymbols(true);
          }
        }
        if (activeTab && !writes.current.has(activeTab.relPath) &&
            (ev.docPaths.includes(activeTab.relPath) || ev.sourcePaths.includes(activeTab.relPath))) {
          const path = activeTab.relPath;
          void Promise.all([bridge.readMarkdownFile(path), bridge.statFile(path)]).then(([fresh, stat]) => {
            if (!active || activeTabRef.current !== activeTab) return;
            if (stat.exists) lastDiskMtimeRef.current.set(path, stat.mtimeMs);
            receiveExternal(activeTab, fresh);
          }).catch(() => { /* An editor may replace the file via a temporary rename. */ });
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [root, pushLog, receiveExternal, refreshWorkspaceSymbols]);

  const handleApplyHunkMergedContent = useCallback(
    (nextContent: string, toastMessage: string) => {
      if (!activeTab || activeTabRef.current?.id !== activeTab.id || hunkReview?.docRelPath !== activeTab.id) return;
      pendingExternal.current.delete(activeTab.id);
      if (editorMode === "wysiwyg" && editorHandleRef.current) {
        editorHandleRef.current.applyMarkdownUndoable(nextContent);
      } else {
        handleDocChange(isSourceFile && activeTab.content.includes("\r\n")
          ? nextContent.replace(/\r?\n/g, "\r\n") : nextContent);
      }
      pushToast(toastMessage, { tone: "success" });
    },
    [activeTab, editorMode, handleDocChange, pushToast, isSourceFile, hunkReview]
  );

  const handleCloseTab = useCallback(
    (id: string) => {
      const closing =
        activeTabRef.current?.id === id
          ? activeTabRef.current
          : tabsRef.current.find((t) => t.id === id);
      pendingExternal.current.delete(id);
      disposePinnedPopoversForDoc(id);
      setTabs((prev) => {
        const next = prev.filter((t) => t.id !== id);
        if (activeTabIdRef.current === id) {
          setActiveTabId(next.length > 0 ? next[next.length - 1].id : null);
        }
        return next;
      });
      if (closing?.dirty) {
        pushToast(`已关闭 ${closing.name}（未保存）`, {
          actionLabel: "恢复",
          tone: "warning",
          ms: 7000,
          onAction: () => {
            setTabs((prev) => (prev.some((t) => t.id === closing.id) ? prev : [...prev, closing]));
            setActiveTabId(closing.id);
          },
        });
      }
    },
    [pushToast]
  );

  const handleCloseOtherTabs = useCallback((keepId: string) => {
    tabsRef.current.forEach((t) => {
      if (t.id !== keepId) disposePinnedPopoversForDoc(t.id);
    });
    setTabs((prev) => prev.filter((t) => t.id === keepId));
    setActiveTabId(keepId);
  }, []);

  const handleToggleEditorMode = useCallback(() => {
    if (isSourceFile) return;
    setEditorMode(m => m === "wysiwyg" ? "source" : "wysiwyg");
  }, [isSourceFile]);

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

  const handleToggleF8Term = useCallback((term: string, clearOnly: boolean) => {
    const curTab = activeTabRef.current;
    if (!curTab) return;
    const relPath = curTab.relPath;
    setF8Highlights((prev) => {
      const existingIdx = prev.findIndex((e) => e.term === term);
      let next: F8HighlightEntry[];
      if (clearOnly) {
        next = prev.filter((e) => e.term !== term);
      } else if (existingIdx >= 0) {
        const cur = prev[existingIdx];
        next = prev.map((e, i) =>
          i === existingIdx
            ? { ...e, colorIndex: (cur.colorIndex + 1) % F8_PALETTE_SIZE }
            : e
        );
      } else {
        const used = new Set(prev.map((e) => e.colorIndex));
        let nextColor = 0;
        for (let c = 0; c < F8_PALETTE_SIZE; c++) {
          if (!used.has(c)) {
            nextColor = c;
            break;
          }
        }
        next = [...prev, { term, colorIndex: nextColor }];
      }
      void bridge.saveF8Highlights(relPath, next);
      return next;
    });
  }, []);

  const handleClearAllF8 = useCallback(() => {
    const curTab = activeTabRef.current;
    if (!curTab) return;
    setF8Highlights([]);
    void bridge.saveF8Highlights(curTab.relPath, []);
  }, []);

  const handlePasteImage = useCallback(
    async (file: File): Promise<string | null> => {
      const curTab = activeTabRef.current;
      if (!curTab) return null;
      const ext = file.type.split("/")[1] || "png";
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || "");
          resolve(res.replace(/^data:[^;]+;base64,/, ""));
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const saved = await bridge.savePastedAsset(curTab.relPath, ext, base64);
      const nodes = await bridge.listWorkspaceTree();
      setTree(nodes);
      pushToast(`已保存 ${saved.fileName}`, { tone: "success" });
      return saved.markdownPath;
    },
    [pushToast]
  );

  const handleExtractDiagram = useCallback(
    async (pos: number, lang: "html" | "svg", code: string, pngBase64: string | null) => {
      const curTab = activeTabRef.current;
      if (!curTab) return;
      try {
        const title = `${curTab.name.replace(/\.md$/i, "")}_${lang}`;
        const extracted = await bridge.extractHtmlDiagram(
          curTab.relPath,
          title,
          code,
          pngBase64
        );
        editorHandleRef.current?.extractDiagramAtPos(pos, extracted.markdownImageRef);
        const nodes = await bridge.listWorkspaceTree();
        setTree(nodes);
        const extractedTabId = curTab.id;
        pushToast(`已抽离 ${extracted.htmlFileName}`, {
          tone: "success",
          actionLabel: "撤销",
          ms: 7000,
          dismissOnUndo: true,
          onAction: () => {
            if (activeTabRef.current?.id === extractedTabId) {
              editorHandleRef.current?.undo({ preserveScroll: true });
            }
          },
        });
        pushLog("diagram", extracted.htmlFileName);
      } catch (err) {
        pushToast(`抽离失败：${String(err)}`, { tone: "warning" });
      }
    },
    [pushToast, pushLog]
  );

  const handleLargeHtmlPasted = useCallback(
    (pos: number, lang: "html" | "svg", content: string, lineCount: number) => {
      pushToast(`长 ${lang.toUpperCase()}（${lineCount} 行）`, {
        actionLabel: "抽离",
        ms: 8500,
        onAction: () => {
          void generateStaticFallbackPng(content, lang, lang.toUpperCase()).then((png) =>
            handleExtractDiagram(pos, lang, content, png)
          );
        },
      });
    },
    [pushToast, handleExtractDiagram]
  );

  const handleHexDumpPasted = useCallback(
    (pos: number, rawText: string) => {
      pushToast("检测到字节流", {
        actionLabel: "转为 hex",
        ms: 7000,
        onAction: () => {
          editorHandleRef.current?.convertToHexBlockAtPos(pos, rawText);
        },
      });
    },
    [pushToast]
  );

  const handleLoadCustomCss = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = () => {
        let styleEl = document.getElementById("emde-custom-theme-style");
        if (!styleEl) {
          styleEl = document.createElement("style");
          styleEl.id = "emde-custom-theme-style";
          document.head.appendChild(styleEl);
        }
        styleEl.textContent = String(reader.result || "");
        pushToast(`已应用 ${file.name}`, { tone: "success" });
      };
      reader.readAsText(file);
    },
    [pushToast]
  );

  const handleOpenContextMenu = useCallback(
    (x: number, y: number, items: ContextMenuAction[]) => {
      setContextMenu({ x, y, items });
    },
    []
  );

  const handlePrint = useCallback(async () => {
    const tab = activeTabRef.current;
    if (!tab) return;
    await Promise.all([preparePrintSemantics(), sourceHandleRef.current?.preparePrint()]);
    if (activeTabRef.current?.id !== tab.id) return;
    pushLog("export", "打印 / PDF");
    preparePrintSources(true);
    sourceHandleRef.current?.setPrint(true);
    requestAnimationFrame(() => {
      window.print();
    });
  }, [pushLog]);

  const handleOpenFind = useCallback(() => {
    setFindOpen(true);
    setFindShowReplace(false);
  }, []);

  const handleOpenHistory = useCallback(() => {
    const cur = activeTabRef.current;
    if (!cur) return;
    void bridge.recordDocSnapshot(cur.relPath, cur.content, "manual").then(() => {
      setHunkReview({
        kind: "history",
        docRelPath: cur.relPath,
        currentContent: cur.content,
      });
    });
  }, []);

  const handleAdjustFontSize = useCallback((delta: number) => {
    setFontSize((s) => Math.max(14, Math.min(20, s + delta)));
  }, []);

  const handleToggleReadingWidth = useCallback(() => {
    setReadingWidth((w) => (w === "standard" ? "wide" : "standard"));
  }, []);

  const handleSaveCommand = useCallback(() => {
    void handleSave(false);
  }, [handleSave]);

  // Global keyboard shortcuts (Ctrl+K, Ctrl+P, Ctrl+F, Ctrl+H, Ctrl+S, Ctrl+B, Ctrl+Shift+B, Ctrl+/, Ctrl+= / - / 0)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (key === "p") {
        e.preventDefault();
        handlePrint();
      } else if (key === "f") {
        e.preventDefault();
        setFindOpen(true);
        setFindShowReplace(false);
      } else if (key === "h") {
        e.preventDefault();
        setFindOpen(true);
        setFindShowReplace(true);
      } else if (key === "s") {
        e.preventDefault();
        void handleSave(false);
      } else if (key === "b" && e.shiftKey) {
        e.preventDefault();
        if (viewMode === "write") {
          handleChangeViewMode("read");
          setRightSidebarOpen(true);
        } else {
          setRightSidebarOpen((v) => !v);
        }
      } else if (key === "b" && !e.shiftKey) {
        const target = e.target as HTMLElement | null;
        if (!target?.closest(".ProseMirror")) {
          e.preventDefault();
          setSidebarOpen((v) => !v);
        }
      } else if (e.key === "/") {
        e.preventDefault();
        handleToggleEditorMode();
      } else if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        setFontSize((s) => Math.min(20, s + 1));
      } else if (e.key === "-") {
        e.preventDefault();
        setFontSize((s) => Math.max(14, s - 1));
      } else if (e.key === "0") {
        e.preventDefault();
        setFontSize(16);
      } else if (
        !e.defaultPrevented &&
        !e.isComposing &&
        !e.altKey &&
        (key === "z" || (key === "y" && !e.shiftKey))
      ) {
        if (paletteOpen || hunkReview || lightboxImage) return;
        const isEditableHost = (el: EventTarget | null): boolean => {
          if (!(el instanceof HTMLElement)) return false;
          return (
            el.tagName === "INPUT" ||
            el.tagName === "TEXTAREA" ||
            el.tagName === "SELECT" ||
            el.isContentEditable ||
            Boolean(el.closest("input, textarea, select, [contenteditable='true']"))
          );
        };
        if (isEditableHost(e.target) || isEditableHost(document.activeElement)) return;
        const isUndo = key === "z" && !e.shiftKey;
        if (!isSourceFile && editorMode === "wysiwyg") {
          const handled = isUndo
            ? editorHandleRef.current?.undo({ preserveScroll: true })
            : editorHandleRef.current?.redo({ preserveScroll: true });
          if (handled) e.preventDefault();
        } else if (sourceHandleRef.current) {
          const handled = isUndo
            ? sourceHandleRef.current.undo()
            : sourceHandleRef.current.redo();
          if (handled) e.preventDefault();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    handleSave,
    handlePrint,
    handleToggleEditorMode,
    handleChangeViewMode,
    viewMode,
    paletteOpen,
    hunkReview,
    lightboxImage,
    isSourceFile,
    editorMode,
  ]);

  const paletteCommands = useMemo<PaletteCommand[]>(
    () => !paletteOpen ? [] : buildPaletteCommands({
        recent,
        theme,
        fontPreset,
        readingWidth,
        editorMode,
        viewMode,
        sidebarOpen,
        rightSidebarOpen,
        autoSaveEnabled,
        onSave: () => void handleSave(false),
        onPrint: handlePrint,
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
        onToggleReadingWidth: handleToggleReadingWidth,
        onZoomIn: () => setFontSize((s) => Math.min(20, s + 1)),
        onZoomOut: () => setFontSize((s) => Math.max(14, s - 1)),
        onZoomReset: () => setFontSize(16),
        onTriggerCustomCss: () => customThemeInputRef.current?.click(),
        onOpenWorkspaceDialog: () => void handleOpenWorkspaceDialog(),
        onClearAllF8: handleClearAllF8,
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
      isSourceFile,
      handleToggleEditorMode,
      toggleWrap,
      wrapped,
      recent,
      switchWorkspace,
      theme,
      fontPreset,
      readingWidth,
      editorMode,
      viewMode,
      sidebarOpen,
      rightSidebarOpen,
      autoSaveEnabled,
      handleSave,
      handlePrint,
      handleOpenFind,
      handleOpenHistory,
      handleToggleReadingWidth,
      handleOpenWorkspaceDialog,
      handleChangeViewMode,
      handleClearAllF8,
      pushToast,
      pushLog,
    ]
  );

  // Stable callbacks so toggling CommandPalette (Ctrl+K) NEVER re-renders heavy editor or sidebars
  const handleToggleSidebar = useCallback(() => setSidebarOpen((v) => !v), []);
  const handleToggleRightSidebar = useCallback(() => setRightSidebarOpen((v) => !v), []);
  const handleCloseRightSidebar = useCallback(() => setRightSidebarOpen(false), []);
  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handleMoveTab = useCallback((id: string, to: number) => {
    setTabs((prev) => {
      const from = prev.findIndex(tab => tab.id === id);
      if (from < 0 || to < 0 || to >= prev.length || from === to) return prev;
      const next = prev.slice();
      next.splice(from, 1);
      next.splice(to, 0, prev[from]);
      return next;
    });
  }, []);

  const handleSelectTab = useCallback((id: string) => {
    setActiveTabId(id);
    setSelection({ kind: "none" });
  }, []);
  const handleOpenFileStable = useCallback((p: string) => {
    void openFile(p);
  }, [openFile]);
  const handleCreateFileStable = useCallback((p: string) => {
    void handleCreateFile(p);
  }, [handleCreateFile]);
  const handleCreateDirStable = useCallback((p: string) => {
    void handleCreateDir(p);
  }, [handleCreateDir]);
  const handleRenameEntryStable = useCallback((o: string, n: string) => {
    void handleRenameEntry(o, n);
  }, [handleRenameEntry]);
  const handleDeleteEntryStable = useCallback((p: string, isDir: boolean) => {
    void handleDeleteEntry(p, isDir);
  }, [handleDeleteEntry]);
  const handleOpenLightbox = useCallback(
    (src: string, alt: string, rawSrc?: string, adaptKey?: string) => {
      setLightboxImage({ src, alt, rawSrc, adaptKey });
    },
    []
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
    [openFile, pushToast]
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
    [pushLog, pushToast]
  );
  const isRightExpandedWidth = rightWidth >= 600;
  const handleToggleExpandRightWidth = useCallback(() => {
    setRightWidth((cur) => {
      if (cur >= 600) {
        return Math.max(360, Math.min(540, rightPrevWidthRef.current || 460));
      }
      rightPrevWidthRef.current = cur;
      const target = Math.round(Math.min(720, Math.max(620, window.innerWidth * 0.46)));
      return target;
    });
  }, []);
  const handleFocusDriftAnchor = useCallback(
    (src: string, locatorLabel: string) => {
      if (isSourceFile) return;
      if (editorMode === "source") {
        setEditorMode("wysiwyg");
        requestAnimationFrame(() => {
          focusDriftDrawerForAnchor(src, locatorLabel);
        });
      } else {
        focusDriftDrawerForAnchor(src, locatorLabel);
      }
    },
    [editorMode, isSourceFile]
  );
  const handleSyncSingleDrift = useCallback((src: string, locatorLabel: string) => {
    syncSingleDriftAnchor(src, locatorLabel);
  }, []);
  const handleSyncAllDrifted = useCallback(() => {
    const n = syncAllDriftedCodeBlocks();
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
  const handleResetFontSize = useCallback(() => setFontSize(16), []);
  const handleJumpPaletteOutline = useCallback((pos: number) => {
    editorHandleRef.current?.scrollToPos(pos);
  }, []);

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

  // Structurally stabilized tab metadata for TopBar so editing document content NEVER re-renders TopBar
  const prevTabHeadersRef = useRef<TopBarTab[]>([]);
  const tabHeaders = useMemo<TopBarTab[]>(() => {
    const prev = prevTabHeadersRef.current;
    if (
      prev.length === tabs.length &&
      prev.every(
        (p, i) =>
          p.id === tabs[i].id &&
          p.relPath === tabs[i].relPath &&
          p.name === tabs[i].name &&
          p.dirty === tabs[i].dirty
      )
    ) {
      return prev;
    }
    const next = tabs.map((t) => ({
      id: t.id,
      relPath: t.relPath,
      name: t.name,
      dirty: t.dirty,
    }));
    prevTabHeadersRef.current = next;
    return next;
  }, [tabs]);

  const showRightInspector = viewMode !== "write" && rightSidebarOpen;
  const rightInspectorMountedRef = useRef(false);
  if (showRightInspector) rightInspectorMountedRef.current = true;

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
        sidebarOpen={sidebarOpen}
        onToggleSidebar={handleToggleSidebar}
        rightSidebarOpen={rightSidebarOpen}
        onToggleRightSidebar={handleToggleRightSidebar}
        onOpenWorkspace={handleOpenWorkspaceDialog}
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
        onToggleReadingWidth={handleToggleReadingWidth}
        fontSize={fontSize}
        onAdjustFontSize={handleAdjustFontSize}
        onResetFontSize={handleResetFontSize}
        onSaveDocument={handleSaveCommand}
        onPrintDocument={handlePrint}
        onOpenFind={handleOpenFind}
        onOpenHistory={handleOpenHistory}
      />

      <div className="emde-main-layout">
        {sidebarOpen && (
          <>
            <LeftSidebar
              width={leftWidth}
              tree={tree}
              activeRelPath={activeTab?.relPath ?? null}
              outline={outline}
              activeOutlineId={activeOutlineId}
              f8Highlights={f8Highlights}
              onOpenFile={handleOpenFileStable}
              onCreateFile={handleCreateFileStable}
              onCreateDir={handleCreateDirStable}
              onRenameEntry={handleRenameEntryStable}
              onDeleteEntry={handleDeleteEntryStable}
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
            activeIndex={findMatchCount > 0 ? ((findActiveIdx % findMatchCount) + findMatchCount) % findMatchCount : 0}
            showReplace={findShowReplace}
            replaceText={replaceText}
            onChangeQuery={(q) => {
              setFindQuery(q);
              setFindActiveIdx(0);
            }}
            onChangeReplaceText={setReplaceText}
            onToggleReplace={() => setFindShowReplace((v) => !v)}
            onPrev={() =>
              setFindActiveIdx((i) =>
                findMatchCount > 0 ? (i - 1 + findMatchCount) % findMatchCount : 0
              )
            }
            onNext={() =>
              setFindActiveIdx((i) => (findMatchCount > 0 ? (i + 1) % findMatchCount : 0))
            }
            onReplaceOne={() => {
              if (!findQuery.trim()) return;
              const remaining =
                editorMode === "wysiwyg"
                  ? editorHandleRef.current?.replaceCurrent(replaceText) ?? 0
                  : sourceHandleRef.current?.replaceCurrent(findQuery, findActiveIdx, replaceText) ?? 0;
              setFindMatchCount(remaining);
            }}
            onReplaceAll={() => {
              if (!findQuery.trim()) return;
              const count =
                editorMode === "wysiwyg"
                  ? editorHandleRef.current?.replaceAll(replaceText) ?? 0
                  : sourceHandleRef.current?.replaceAll(findQuery, replaceText) ?? 0;
              setFindMatchCount(0);
              if (count > 0) {
                pushToast(`已替换 ${count} 处`, { tone: "success", ms: 2000 });
              }
            }}
            onClose={() => {
              setFindOpen(false);
              setFindShowReplace(false);
              setFindQuery("");
            }}
          />
          {!activeTab ? (
            <div className="emde-welcome">
              <div className="emde-welcome-mark">EMDE</div>
              <div className="emde-welcome-actions">
                <button
                  type="button"
                  className="emde-primary-btn"
                  onClick={handleOpenWorkspaceDialog}
                >
                  打开目录
                </button>
                <button
                  type="button"
                  className="emde-secondary-btn"
                  onClick={() => setPaletteOpen(true)}
                >
                  命令面板 <kbd>{modKey("K")}</kbd>
                </button>
              </div>
            </div>
          ) : editorMode === "wysiwyg" ? (
            <div className="emde-document-scroll" ref={docScrollRef}>
              <ProseMirrorEditor
                key={root}
                docKey={activeTab.relPath}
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
                onAnchorSynced={handleAnchorSynced}
                onHistoryApplied={dismissUndoToasts}
                editorRef={editorHandleRef}
              />
            </div>
          ) : (
            <>
              {!isSourceFile && <pre className="emde-print-source">{activeTab.content}</pre>}
              <SourceEditor
                onScroller={setSourceScroller}
                key={root}
                docKey={activeTab.relPath}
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
            </>
          )}
        </main>

        {showRightInspector && (
          <div
            className="emde-resizer"
            onMouseDown={(e) => startResize("right", e.clientX)}
          />
        )}

        {rightInspectorMountedRef.current && (
          <React.Suspense fallback={null}>
            <RightInspector
              open={rightSidebarOpen}
              width={rightWidth}
              isExpandedWidth={isRightExpandedWidth}
              onToggleExpandWidth={handleToggleExpandRightWidth}
              docKey={activeTab?.relPath ?? ""}
              theme={theme}
              viewMode={viewMode}
              f8Highlights={f8Highlights}
              onOpenLightbox={handleOpenLightbox}
              onOpenLink={handleOpenMarkdownLink}
              onToggleF8Term={handleToggleF8Term}
              onClearAllF8={handleClearAllF8}
              activeTab={rightPanelTab}
              onChangeTab={setRightPanelTab}
              selection={selection}
              proofreadIssues={proofreadIssues}
              references={references}
              onFindReferences={findReferences}
              onOpenReference={openReference}
              contextHistory={contextHistory}
              structLayouts={structLayouts}
              structSourceLabel={structSourceLabel}
              focusedStructTarget={structSourcePref === "context" ? ctxFocusTarget : null}
              activeAbi={activeAbi}
              onChangeAbi={setActiveAbi}
              onTrackSymbol={handleTrackSymbolStable}
              onOpenSymbolContext={handleOpenSymbolContext}
              onContextBack={handleContextBack}
              onContextForward={handleContextForward}
              onContextJumpIndex={handleContextJumpIndex}
              onClearContext={handleClearContext}
              onRefreshProofread={handleRefreshProofread}
              onJumpIssueLine={handleJumpIssueLine}
              onOpenContextMenu={handleOpenContextMenu}
              onClose={handleCloseRightSidebar}
            />
          </React.Suspense>
        )}
      </div>

      <StatusBar
        relPath={activeTab?.relPath ?? null}
        content={activeTab?.content ?? ""}
        dirty={Boolean(activeTab?.dirty)}
        hasWorkspaceConfig={Boolean(workspace?.hasConfig)}
        isTauri={isTauriRuntime()}
        fontSize={fontSize}
        driftedAnchors={driftedAnchors}
        onFocusDriftAnchor={handleFocusDriftAnchor}
        onSyncDriftAnchor={handleSyncSingleDrift}
        onSyncAllDrifted={handleSyncAllDrifted}
        engineLabel={engineLabel}
        engineTitle={engineTitle}
        onResetFontSize={handleResetFontSize}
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
      />

      {hunkReview && (
        <React.Suspense fallback={null}>
          <HunkReviewModal
            mode={hunkReview}
            onClose={() => setHunkReview(null)}
            onApplyContent={handleApplyHunkMergedContent}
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

      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};
