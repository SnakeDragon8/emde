import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { refreshCodeSemantics } from "@/codeblock/CodeBlockNodeView";
import { clearMarkdownFenceCache } from "@/codeblock/markdownFences";
import { clearCtrlPeekCache } from "@/codeblock/ctrlHoverPeek";
import { F8_PALETTE_SIZE } from "@/codeblock/f8Highlight";
import type { ProseMirrorEditorHandle } from "@/editor/ProseMirrorEditor";
import type { SourceEditorHandle } from "@/editor/SourceEditor";
import type { HunkReviewMode } from "@/layout/HunkReviewModal";
import { bridge } from "@/services/bridge";
import { invalidatePdfCachePaths } from "@/services/pdfRuntime";
import { invalidateThemeImageCache } from "@/utils/themeImageVariants";
import { projectRequests } from "@/services/codeRequests";
import type {
  AbiSpec,
  AnchorCheckResult,
  ClangdStatus,
  EditorMode,
  F8HighlightEntry,
  OpenTab,
  ProjectCompileInfo,
  ProofreadIssue,
  SymbolSummary,
  TreeNode,
  ViewMode,
  WorkspaceDiscovery,
} from "@/types/emde";
import { generateStaticFallbackPng } from "@/viewers/htmlSandboxUtils";
import { PROOFREAD_DEBOUNCE_MS } from "./appPrefs";
import type { PushLogFn, PushToastFn } from "./usePreferencesAndToasts";

export interface UseWorkspaceSyncOptions {
  workspace: WorkspaceDiscovery | null;
  root: string | undefined;
  activeTab: OpenTab | null;
  activeTabId: string | null;
  isSourceFile: boolean;
  editorMode: EditorMode;
  viewMode: ViewMode;
  paletteOpen: boolean;
  engineStatus: ClangdStatus | null;
  tabsRef: React.MutableRefObject<OpenTab[]>;
  activeTabRef: React.MutableRefObject<OpenTab | null>;
  currentWorkspaceRef: React.MutableRefObject<WorkspaceDiscovery | null>;
  writesRef: React.MutableRefObject<Map<string, Promise<void>>>;
  pendingExternalRef: React.MutableRefObject<Map<string, string>>;
  lastDiskMtimeRef: React.MutableRefObject<Map<string, number>>;
  editorHandleRef: React.MutableRefObject<ProseMirrorEditorHandle | null>;
  sourceHandleRef: React.MutableRefObject<SourceEditorHandle | null>;
  notifyExternalConflictChange?: () => void;
  setTree: React.Dispatch<React.SetStateAction<TreeNode[]>>;
  setTabs: React.Dispatch<React.SetStateAction<OpenTab[]>>;
  setActiveTabId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveAbi: React.Dispatch<React.SetStateAction<AbiSpec>>;
  handleDocChange: (nextContent: string) => void;
  refreshEngineStatus: () => Promise<void>;
  resetLastLoggedEngineKey: () => void;
  pushLog: PushLogFn;
  pushToast: PushToastFn;
}

export function useWorkspaceSync(opts: UseWorkspaceSyncOptions) {
  const {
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
  } = opts;

  const [f8Highlights, setF8Highlights] = useState<F8HighlightEntry[]>([]);
  const f8HighlightsRef = useRef<F8HighlightEntry[]>(f8Highlights);
  useLayoutEffect(() => {
    f8HighlightsRef.current = f8Highlights;
  }, [f8Highlights]);

  const [proofreadIssues, setProofreadIssues] = useState<ProofreadIssue[]>([]);
  const [anchorChecks, setAnchorChecks] = useState<AnchorCheckResult[]>([]);
  const [hunkReview, setHunkReview] = useState<HunkReviewMode>(null);
  const [workspaceSymbols, setWorkspaceSymbols] = useState<SymbolSummary[]>([]);
  const [compileInfo, setCompileInfo] = useState<ProjectCompileInfo | null>(null);

  const paletteOpenRef = useRef<boolean>(paletteOpen);
  useLayoutEffect(() => {
    paletteOpenRef.current = paletteOpen;
  }, [paletteOpen]);

  const symbolsLoadedRootRef = useRef<string | null>(null);
  const symbolsDirtyRef = useRef<boolean>(false);
  const symbolsLoadingRef = useRef<boolean>(false);

  const resetSyncForWorkspaceSwitch = useCallback(() => {
    setAnchorChecks([]);
    setProofreadIssues([]);
    setHunkReview(null);
    symbolsLoadedRootRef.current = null;
    symbolsDirtyRef.current = false;
    setWorkspaceSymbols([]);
    setCompileInfo(null);
  }, []);

  // Clear stale anchor checks & proofread issues immediately on tab switch or source file activation
  useEffect(() => {
    setAnchorChecks([]);
    setProofreadIssues([]);
  }, [activeTabId]);

  useEffect(() => {
    if (isSourceFile) {
      setAnchorChecks([]);
      setProofreadIssues([]);
    }
  }, [isSourceFile]);

  // Load persisted F8 highlights for the active tab (keyed strictly by authoritative `tab.id`)
  useEffect(() => {
    setF8Highlights([]);
    if (!activeTabId || activeTab?.isUntitled) return;
    let cancelled = false;
    void bridge
      .loadF8Highlights(activeTabId)
      .then((items) => {
        if (!cancelled) setF8Highlights(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [root, activeTabId, activeTab?.isUntitled]);

  const handleToggleF8Term = useCallback((term: string, clearOnly: boolean) => {
    const curTab = activeTabRef.current;
    if (!curTab) return;
    const prev = f8HighlightsRef.current;
    const existingIdx = prev.findIndex((e) => e.term === term);
    let next: F8HighlightEntry[];
    if (clearOnly) {
      next = prev.filter((e) => e.term !== term);
    } else if (existingIdx >= 0) {
      const cur = prev[existingIdx];
      next = prev.map((e, i) =>
        i === existingIdx ? { ...e, colorIndex: (cur.colorIndex + 1) % F8_PALETTE_SIZE } : e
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
    f8HighlightsRef.current = next;
    setF8Highlights(next);
    if (!curTab.isUntitled) {
      void bridge.saveF8Highlights(curTab.id, next);
    }
  }, [activeTabRef]);

  const handleClearAllF8 = useCallback(() => {
    const curTab = activeTabRef.current;
    if (!curTab) return;
    f8HighlightsRef.current = [];
    setF8Highlights([]);
    if (!curTab.isUntitled) {
      void bridge.saveF8Highlights(curTab.id, []);
    }
  }, [activeTabRef]);

  // Proofread scanner: read activeTab via ref so callback identity stays stable during typing
  // (prevents breaking RightInspector / ContextWindowPane React.memo on every keystroke).
  const proofreadSeqRef = useRef(0);
  const runProofread = useCallback(async () => {
    const seq = ++proofreadSeqRef.current;
    const cur = activeTabRef.current;
    if (!cur || isSourceFile) {
      setProofreadIssues((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    try {
      const issues = await bridge.runProofreadScan(cur.relPath, cur.content);
      if (seq !== proofreadSeqRef.current) return;
      setProofreadIssues(issues);
      pushLog("check", `${issues.length} 项`);
    } catch {
      if (seq === proofreadSeqRef.current) {
        setProofreadIssues((prev) => (prev.length === 0 ? prev : []));
      }
    }
  }, [activeTabRef, isSourceFile, root, pushLog]);

  useEffect(() => {
    if (viewMode !== "proofread") return;
    const timer = window.setTimeout(runProofread, PROOFREAD_DEBOUNCE_MS);
    return () => {
      ++proofreadSeqRef.current;
      window.clearTimeout(timer);
    };
  }, [viewMode, activeTab?.relPath, activeTab?.content, runProofread]);

  // Watcher events and polling share conflict handling.
  const receiveExternal = useCallback(
    (tab: OpenTab, fresh: string) => {
      const path = tab.externalPath ?? tab.relPath;
      if (writesRef.current.has(path) || fresh === tab.content || fresh === tab.savedContent) return;
      if (!tab.dirty) {
        if (!tab.externalPath && !tab.isUntitled) {
          void bridge.recordDocSnapshot(path, tab.content, "external");
        }
        if (activeTabRef.current?.id === tab.id) {
          activeTabRef.current = { ...activeTabRef.current, content: fresh, savedContent: fresh, dirty: false };
        }
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id ? { ...t, content: fresh, savedContent: fresh, dirty: false } : t
          )
        );
        pushLog("watch", "热更新 " + path);
        return;
      }
      if (pendingExternalRef.current.get(path) === fresh) return;
      pendingExternalRef.current.set(path, fresh);
      notifyExternalConflictChange?.();
      if (!tab.externalPath && !tab.isUntitled) {
        void bridge.recordDocSnapshot(path, fresh, "external");
      }
      pushToast(tab.name + " 已在外部修改", {
        tone: "warning",
        actionLabel: "按块审查",
        ms: 9000,
        onAction: () => {
          const current = tabsRef.current.find((t) => t.id === tab.id);
          const diskContent = pendingExternalRef.current.get(path);
          if (!current || diskContent === undefined) return;
          setActiveTabId(tab.id);
          setHunkReview({
            kind: "external",
            tabId: tab.id,
            docRelPath: path,
            localContent: current.content,
            diskContent,
          });
        },
      });
    },
    [notifyExternalConflictChange, pendingExternalRef, pushLog, pushToast, setActiveTabId, setTabs, tabsRef, writesRef]
  );

  // Reader-first external file hot-reload (focus check + 3s poll ONLY for external loose files)
  useEffect(() => {
    if (!activeTab || activeTab.isUntitled) return;
    let cancelled = false;

    const checkExternalUpdate = async () => {
      const curTab = activeTabRef.current;
      if (!curTab || curTab.isUntitled) return;
      const key = curTab.externalPath ?? curTab.relPath;
      try {
        const st = curTab.externalPath
          ? await bridge.statExternalFile(curTab.externalPath)
          : await bridge.statFile(curTab.relPath);
        if (cancelled || activeTabRef.current !== curTab || !st.exists || st.mtimeMs === 0) return;
        const known = lastDiskMtimeRef.current.get(key);
        if (known === undefined) {
          lastDiskMtimeRef.current.set(key, st.mtimeMs);
          return;
        }
        if (st.mtimeMs > known) {
          const fresh = curTab.externalPath
            ? await bridge.readExternalFile(curTab.externalPath)
            : await bridge.readMarkdownFile(curTab.relPath);
          if (cancelled || activeTabRef.current?.id !== curTab.id) return;
          // Flush any debounced editor edits before deciding silent reload vs conflict review
          editorHandleRef.current?.flushPendingChanges();
          sourceHandleRef.current?.flushPendingChanges();
          const latest = activeTabRef.current;
          if (!latest || latest.id !== curTab.id) return;
          lastDiskMtimeRef.current.set(key, st.mtimeMs);
          receiveExternal(latest, fresh);
        }
      } catch {
        // ignore transient stat errors
      }
    };

    void checkExternalUpdate();
    const onFocus = () => {
      void checkExternalUpdate();
      if (currentWorkspaceRef.current) {
        void bridge.listWorkspaceTree().then(setTree).catch(() => {});
      }
    };
    window.addEventListener("focus", onFocus);
    const interval = activeTab.externalPath
      ? window.setInterval(() => {
          if (document.visibilityState === "visible") {
            void checkExternalUpdate();
          }
        }, 3000)
      : null;

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      if (interval !== null) window.clearInterval(interval);
    };
  }, [
    root,
    activeTab?.id,
    activeTab?.relPath,
    activeTab?.externalPath,
    activeTab?.isUntitled,
    activeTabRef,
    currentWorkspaceRef,
    lastDiskMtimeRef,
    receiveExternal,
    setTree,
  ]);

  const refreshWorkspaceSymbols = useCallback(async (force = false) => {
    const ws = currentWorkspaceRef.current;
    if (!ws?.hasConfig) return;
    const wsRoot = ws.workspaceRoot;
    if (!force && symbolsLoadedRootRef.current === wsRoot && !symbolsDirtyRef.current) {
      return;
    }
    if (symbolsLoadingRef.current) return;
    symbolsLoadingRef.current = true;
    try {
      const items = await bridge.listWorkspaceSymbols();
      if (currentWorkspaceRef.current?.workspaceRoot === wsRoot) {
        symbolsLoadedRootRef.current = wsRoot;
        symbolsDirtyRef.current = false;
        setWorkspaceSymbols(items);
      }
    } catch {
      // ignore transient scan errors
    } finally {
      symbolsLoadingRef.current = false;
    }
  }, [currentWorkspaceRef]);

  useEffect(() => {
    if (paletteOpen) {
      void refreshWorkspaceSymbols();
    }
  }, [paletteOpen, refreshWorkspaceSymbols]);

  // Sync default ABI from workspace.json & warm engine/compile-db lazily after first paint
  useEffect(() => {
    if (!workspace) return;
    let disposed = false;
    resetLastLoggedEngineKey();
    clearCtrlPeekCache();
    const abiCfg = workspace.config.hardware?.defaultAbi;
    if (abiCfg) {
      setActiveAbi({
        pointerBits: abiCfg.pointerBits >= 64 ? 64 : 32,
        endian: abiCfg.endian === "big" ? "big" : "little",
        pack: null,
      });
    }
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
  }, [
    workspace,
    pushLog,
    refreshEngineStatus,
    refreshWorkspaceSymbols,
    resetLastLoggedEngineKey,
    setActiveAbi,
  ]);

  useEffect(() => {
    const onDirty = () => {
      if (engineStatus?.mode !== "clangd") {
        void refreshEngineStatus();
      }
    };
    window.addEventListener("emde:engine-status-dirty", onDirty);
    return () => window.removeEventListener("emde:engine-status-dirty", onDirty);
  }, [engineStatus?.mode, refreshEngineStatus]);

  // Source anchor drift checking (`<!-- emde:src=... -->`):
  // Short-circuit immediately when document has zero `emde:src=` markers (avoids sending 60 KB
  // markdown over IPC after every edit) and shallow-compare results to preserve referential equality.
  const anchorSeqRef = useRef(0);
  const refreshAnchors = useCallback(async () => {
    const seq = ++anchorSeqRef.current;
    const cur = activeTabRef.current;
    if (!cur || isSourceFile || !cur.content.includes("emde:src=")) {
      setAnchorChecks((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    try {
      const checks = await bridge.checkDocAnchors(cur.relPath, cur.content);
      if (seq === anchorSeqRef.current) {
        setAnchorChecks((prev) => {
          if (
            prev.length === checks.length &&
            prev.every(
              (p, i) =>
                p.anchorLine === checks[i].anchorLine &&
                p.src === checks[i].src &&
                p.locatorLabel === checks[i].locatorLabel &&
                p.status === checks[i].status &&
                p.docHash === checks[i].docHash &&
                p.liveHash === checks[i].liveHash &&
                p.liveStartLine === checks[i].liveStartLine
            )
          ) {
            return prev;
          }
          return checks;
        });
      }
    } catch {
      if (seq === anchorSeqRef.current) {
        setAnchorChecks((prev) => (prev.length === 0 ? prev : []));
      }
    }
  }, [activeTabRef, root, isSourceFile]);

  const refreshAnchorsRef = useRef(refreshAnchors);
  useLayoutEffect(() => {
    refreshAnchorsRef.current = refreshAnchors;
  }, [refreshAnchors]);

  useEffect(() => {
    if (!activeTab || isSourceFile || !activeTab.content.includes("emde:src=")) {
      setAnchorChecks((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const timer = window.setTimeout(() => {
      void refreshAnchors();
    }, 400);
    return () => {
      ++anchorSeqRef.current;
      window.clearTimeout(timer);
    };
  }, [activeTab?.relPath, activeTab?.content, isSourceFile, refreshAnchors]);

  // Subscribe to Rust `notify` filesystem watcher events (source drift + external doc edits)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let active = true;
    if (!root) return;
    void bridge
      .onWorkspaceFsChange((ev) => {
        if (!active) return;
        const allChangedPaths = [
          ...ev.docPaths,
          ...ev.sourcePaths,
          ...(ev.hardwarePaths ?? []),
          ...(ev.sidecarPaths ?? []),
        ];
        invalidatePdfCachePaths(allChangedPaths);
        invalidateThemeImageCache(allChangedPaths);
        if (ev.sourcePaths.length > 0) {
          projectRequests.clear();
          clearMarkdownFenceCache();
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
        const affectedTabs = tabsRef.current.filter(
          (t) =>
            !t.isUntitled &&
            !t.externalPath &&
            !writesRef.current.has(t.relPath) &&
            (ev.docPaths.includes(t.relPath) || ev.sourcePaths.includes(t.relPath))
        );
        for (const target of affectedTabs) {
          const path = target.relPath;
          const targetId = target.id;
          void Promise.all([bridge.readMarkdownFile(path), bridge.statFile(path)])
            .then(([fresh, stat]) => {
              if (!active) return;
              // Flush any debounced edits on the active tab so rapid external writes never overwrite unsaved keystrokes
              if (activeTabRef.current?.id === targetId) {
                editorHandleRef.current?.flushPendingChanges();
                sourceHandleRef.current?.flushPendingChanges();
              }
              const latest =
                activeTabRef.current?.id === targetId
                  ? activeTabRef.current
                  : tabsRef.current.find((t) => t.id === targetId);
              if (!latest) return;
              if (stat.exists && stat.mtimeMs > 0) {
                lastDiskMtimeRef.current.set(path, stat.mtimeMs);
              }
              receiveExternal(latest, fresh);
            })
            .catch(() => {
              /* An editor may replace the file via a temporary rename. */
            });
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
  }, [
    root,
    activeTabRef,
    lastDiskMtimeRef,
    pushLog,
    receiveExternal,
    refreshWorkspaceSymbols,
    sourceHandleRef,
    writesRef,
  ]);

  const handleOpenExternalConflict = useCallback(
    (explicitTab?: OpenTab) => {
      editorHandleRef.current?.flushPendingChanges();
      sourceHandleRef.current?.flushPendingChanges();
      const target = explicitTab ?? activeTabRef.current;
      if (!target || target.isUntitled) return;
      const latest =
        activeTabRef.current?.id === target.id
          ? activeTabRef.current
          : tabsRef.current.find((t) => t.id === target.id) ?? target;
      const path = latest.externalPath ?? latest.relPath;
      const diskContent = pendingExternalRef.current.get(path);
      if (diskContent === undefined) return;
      setActiveTabId(latest.id);
      setHunkReview({
        kind: "external",
        tabId: latest.id,
        docRelPath: path,
        localContent: latest.content,
        diskContent,
      });
    },
    [activeTabRef, editorHandleRef, pendingExternalRef, setActiveTabId, tabsRef]
  );

  const handleKeepLocalExternal = useCallback(() => {
    if (!hunkReview || hunkReview.kind !== "external") return;
    pendingExternalRef.current.delete(hunkReview.docRelPath);
    notifyExternalConflictChange?.();
    setHunkReview(null);
    pushToast("已保留本地内容（按 Ctrl+S 或自动保存将写入磁盘）", { tone: "info", ms: 3200 });
  }, [hunkReview, notifyExternalConflictChange, pendingExternalRef, pushToast]);

  const handleApplyHunkMergedContent = useCallback(
    (nextContent: string, toastMessage: string) => {
      if (!activeTab || activeTabRef.current?.id !== activeTab.id || hunkReview?.tabId !== activeTab.id) {
        return;
      }
      const path = activeTab.externalPath ?? activeTab.relPath;
      pendingExternalRef.current.delete(path);
      notifyExternalConflictChange?.();
      const normalized =
        isSourceFile && activeTab.content.includes("\r\n")
          ? nextContent.replace(/\r?\n/g, "\r\n")
          : nextContent;

      // Sync baseline `savedContent` to the latest disk content on external merge so "全部接受"
      // marks the tab clean immediately without triggering a redundant rewrite, while Ctrl+Z still
      // reverts back to local edits and flips dirty back to true.
      if (hunkReview.kind === "external") {
        const diskBaseline =
          isSourceFile && activeTab.content.includes("\r\n")
            ? hunkReview.diskContent.replace(/\r?\n/g, "\r\n")
            : hunkReview.diskContent;
        const syncBaseline = (prev: OpenTab[]) =>
          prev.map((t) =>
            t.id === activeTab.id
              ? { ...t, savedContent: diskBaseline, dirty: t.content !== diskBaseline }
              : t
          );
        tabsRef.current = syncBaseline(tabsRef.current);
        if (activeTabRef.current?.id === activeTab.id) {
          activeTabRef.current = {
            ...activeTabRef.current,
            savedContent: diskBaseline,
            dirty: activeTabRef.current.content !== diskBaseline,
          };
        }
        setTabs(syncBaseline);
      }

      if (editorMode === "wysiwyg" && editorHandleRef.current) {
        editorHandleRef.current.applyMarkdownUndoable(nextContent);
      } else if (sourceHandleRef.current) {
        sourceHandleRef.current.applyContentUndoable(normalized);
      } else {
        handleDocChange(normalized);
      }
      pushToast(toastMessage, { tone: "success" });
    },
    [
      activeTab,
      activeTabRef,
      editorHandleRef,
      editorMode,
      handleDocChange,
      hunkReview,
      isSourceFile,
      notifyExternalConflictChange,
      pendingExternalRef,
      pushToast,
      setTabs,
      sourceHandleRef,
      tabsRef,
    ]
  );

  const handleOpenHistory = useCallback(() => {
    editorHandleRef.current?.flushPendingChanges();
    sourceHandleRef.current?.flushPendingChanges();
    const cur = activeTabRef.current;
    if (!cur) return;
    if (cur.isUntitled || cur.externalPath) {
      pushToast("仅工作区内文档支持本地快照历史；可先挂载目录为工作区", { tone: "info" });
      return;
    }
    const openModal = () => {
      setHunkReview({
        kind: "history",
        tabId: cur.id,
        docRelPath: cur.relPath,
        currentContent: cur.content,
      });
    };
    if (!cur.dirty) {
      openModal();
      return;
    }
    void bridge
      .recordDocSnapshot(cur.relPath, cur.content, "manual")
      .then(openModal)
      .catch((err) => {
        pushToast(`打开历史快照失败：${String(err)}`, { tone: "warning" });
      });
  }, [activeTabRef, editorHandleRef, pushToast]);

  const handlePasteImage = useCallback(
    async (file: File): Promise<string | null> => {
      const curTab = activeTabRef.current;
      if (!curTab) return null;
      if (curTab.isUntitled) {
        pushToast("请先保存当前未命名文档后再粘贴图片", { tone: "warning" });
        return null;
      }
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
      if (curTab.externalPath) {
        const saved = await bridge.saveExternalPastedAsset(curTab.externalPath, ext, base64);
        pushToast(`已保存 ${saved.fileName}`, { tone: "success" });
        return saved.markdownPath;
      }
      const saved = await bridge.savePastedAsset(curTab.relPath, ext, base64);
      const nodes = await bridge.listWorkspaceTree();
      setTree(nodes);
      pushToast(`已保存 ${saved.fileName}`, { tone: "success" });
      return saved.markdownPath;
    },
    [activeTabRef, pushToast, setTree]
  );

  const handleExtractDiagram = useCallback(
    async (pos: number, lang: "html" | "svg", code: string, pngBase64: string | null) => {
      const curTab = activeTabRef.current;
      if (!curTab) return;
      try {
        const title = `${curTab.name.replace(/\.md$/i, "")}_${lang}`;
        const extracted = await bridge.extractHtmlDiagram(curTab.relPath, title, code, pngBase64);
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
    [activeTabRef, editorHandleRef, pushToast, pushLog, setTree]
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
    [editorHandleRef, pushToast]
  );

  return {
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
  };
}
