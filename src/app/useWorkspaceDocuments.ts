import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clearCtrlPeekCache, invalidateCtrlPeekCache } from "@/codeblock/ctrlHoverPeek";
import type { ProseMirrorEditorHandle } from "@/editor/ProseMirrorEditor";
import type { SourceEditorHandle, SourceHistories } from "@/editor/SourceEditor";
import type { CloseConfirmState } from "@/layout/CloseConfirmModal";
import type { TopBarTab } from "@/layout/TopBar";
import { consumePrefetchedWorkspace } from "@/services/bootWorkspace";
import { bridge } from "@/services/bridge";
import { setPdfCacheNamespace } from "@/services/pdfRuntime";
import { setThemeImageCacheNamespace } from "@/utils/themeImageVariants";
import {
  readRecoveryDrafts,
  removeRecoveryDrafts,
  selectRecoverableDrafts,
  syncRecoveryDraftsForScope,
  writeRecoveryDrafts,
  type DraftRecord,
} from "@/services/draftRecovery";
import { markdownPath } from "@/services/fileLanguage";
import {
  pushRecentFile,
  readRecentFiles,
  readSessions,
  recentLimit,
  restoreTabs,
  writeSessions,
  type RecentFileItem,
} from "@/services/session";
import type {
  EditorMode,
  InspectorSelection,
  LaunchTarget,
  OpenTab,
  TreeNode,
  WorkspaceDiscovery,
} from "@/types/emde";
import { normalizePosixPath, toWorkspaceRelative } from "@/utils/path";
import {
  disposeAllPinnedPopovers,
  disposePinnedPopoversForDoc,
  renamePinnedPopoversForTab,
} from "@/utils/tabPopoverStore";
import { prepareMath } from "@/viewers/MathNodeView";
import { AUTO_SAVE_DEBOUNCE_MS } from "./appPrefs";
import type { PushLogFn, PushToastFn } from "./usePreferencesAndToasts";

export interface UseWorkspaceDocumentsOptions {
  autoSaveEnabled: boolean;
  markdownMode: EditorMode;
  setEditorMode: React.Dispatch<React.SetStateAction<EditorMode>>;
  sourceScroller: HTMLElement | null;
  docScrollRef: React.MutableRefObject<HTMLDivElement | null>;
  editorHandleRef: React.MutableRefObject<ProseMirrorEditorHandle | null>;
  sourceHandleRef?: React.MutableRefObject<SourceEditorHandle | null>;
  pendingExternalRef: React.MutableRefObject<Map<string, string>>;
  lastDiskMtimeRef: React.MutableRefObject<Map<string, number>>;
  onWorkspaceResetRef: React.MutableRefObject<() => void>;
  notifyExternalConflictChange?: () => void;
  externalConflictVersion?: number;
  onOpenExternalConflictRef?: React.MutableRefObject<((tab: OpenTab) => void) | null>;
  setSelection: React.Dispatch<React.SetStateAction<InspectorSelection>>;
  setCloseConfirm: React.Dispatch<React.SetStateAction<CloseConfirmState | null>>;
  collapseSidebarWithoutPersist: () => void;
  revealWindowOnce: () => void;
  pushLog: PushLogFn;
  pushToast: PushToastFn;
}

export function useWorkspaceDocuments(opts: UseWorkspaceDocumentsOptions) {
  const {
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
    externalConflictVersion = 0,
    onOpenExternalConflictRef,
    setSelection,
    setCloseConfirm,
    collapseSidebarWithoutPersist,
    revealWindowOnce,
    pushLog,
    pushToast,
  } = opts;

  const [workspace, setWorkspace] = useState<WorkspaceDiscovery | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [recentFiles, setRecentFiles] = useState<RecentFileItem[]>(readRecentFiles);
  const [wrappedFiles, setWrappedFiles] = useState(() => new Set<string>());
  const [canReopenClosedTab, setCanReopenClosedTab] = useState(false);
  const [recoveryDrafts, setRecoveryDrafts] = useState<DraftRecord[]>([]);

  const [initialSessions] = useState(readSessions);
  const sessionsRef = useRef(initialSessions);
  const [recent, setRecent] = useState(() => initialSessions.map((s) => s.root));
  const writesRef = useRef(new Map<string, Promise<void>>());
  const autoSaveTimersRef = useRef(new Map<string, { timer: number; content: string }>());
  const loadingWorkspaceRef = useRef(false);
  const bootedRef = useRef(false);
  const bootCompletedRef = useRef(false);
  const positionsRef = useRef(new Map<string, number>());
  const untitledSeqRef = useRef(0);
  const closedTabsRef = useRef<OpenTab[]>([]);
  const recoveryDraftsRef = useRef<DraftRecord[]>(recoveryDrafts);
  const handleRecoverDraftsRef = useRef<() => Promise<void>>(async () => {});
  const runWithUnsavedGuardRef = useRef<
    (action: () => Promise<void> | void, confirmTitle: string) => Promise<void>
  >(async (action) => {
    await action();
  });

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) || null,
    [tabs, activeTabId]
  );
  const isSourceFile =
    !!activeTab && !activeTab.isUntitled && !markdownPath.test(activeTab.relPath);
  const editorMode: EditorMode = isSourceFile ? "source" : markdownMode;
  const wrapped = !!activeTabId && wrappedFiles.has(activeTabId);
  const root = workspace?.workspaceRoot;

  const tabsRef = useRef<OpenTab[]>(tabs);
  const treeRef = useRef<TreeNode[]>(tree);
  const activeTabRef = useRef<OpenTab | null>(activeTab);
  const activeTabIdRef = useRef<string | null>(activeTabId);
  const currentWorkspaceRef = useRef<WorkspaceDiscovery | null>(workspace);

  useLayoutEffect(() => {
    tabsRef.current = tabs;
    treeRef.current = tree;
    activeTabRef.current = activeTab;
    activeTabIdRef.current = activeTabId;
    currentWorkspaceRef.current = workspace;
    recoveryDraftsRef.current = recoveryDrafts;
  });

  const syncClosedTabState = useCallback(() => {
    setCanReopenClosedTab(closedTabsRef.current.length > 0);
  }, []);

  const checkRecoveryDrafts = useCallback(
    (loadedTabs: OpenTab[], wsRoot: string | null) => {
      const candidates = selectRecoverableDrafts(readRecoveryDrafts(), loadedTabs, wsRoot);
      recoveryDraftsRef.current = candidates;
      setRecoveryDrafts(candidates);
      if (candidates.length > 0) {
        pushToast(`检测到 ${candidates.length} 份上次异常退出未保存的草稿`, {
          tone: "info",
          actionLabel: "恢复草稿",
          ms: 15000,
          onAction: () => {
            void handleRecoverDraftsRef.current();
          },
        });
      }
    },
    [pushToast]
  );

  const toggleWrap = useCallback(() => {
    if (!activeTabId) return;
    setWrappedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(activeTabId)) next.delete(activeTabId);
      else next.add(activeTabId);
      return next;
    });
  }, [activeTabId]);

  const rememberRecentFile = useCallback((absPath: string) => {
    setRecentFiles((prev) => pushRecentFile(prev, absPath));
  }, []);

  const openFile = useCallback(
    async (relPath: string) => {
      const existing = tabsRef.current.find(
        (t) => !t.externalPath && !t.isUntitled && t.relPath === relPath
      );
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      try {
        const [content, st] = await Promise.all([
          bridge.readMarkdownFile(relPath),
          bridge.statFile(relPath).catch(() => null),
        ]);
        if (markdownPath.test(relPath)) void prepareMath(content);
        if (st?.exists && st.mtimeMs > 0) {
          lastDiskMtimeRef.current.set(relPath, st.mtimeMs);
        }
        const name = relPath.split("/").pop() || relPath;
        const tab: OpenTab = {
          id: relPath,
          relPath,
          name,
          content,
          savedContent: content,
          dirty: false,
        };
        setTabs((prev) =>
          prev.some((t) => !t.externalPath && !t.isUntitled && t.relPath === relPath)
            ? prev
            : [...prev, tab]
        );
        setActiveTabId(tab.id);
        setSelection({ kind: "none" });
        const wsRoot = currentWorkspaceRef.current?.workspaceRoot;
        if (wsRoot) {
          rememberRecentFile(`${wsRoot.replace(/\/+$/, "")}/${relPath}`);
        }
        pushLog("fs", `打开 ${relPath}`);
      } catch (err) {
        pushToast(`无法打开：${String(err)}`, { tone: "warning" });
      }
    },
    [pushLog, pushToast, rememberRecentFile, setSelection]
  );

  const openExternalFile = useCallback(
    async (absPath: string) => {
      const norm = normalizePosixPath(absPath);
      const normLower = norm.toLowerCase();
      const existing = tabsRef.current.find(
        (t) => t.externalPath && t.externalPath.toLowerCase() === normLower
      );
      if (existing) {
        setActiveTabId(existing.id);
        return true;
      }
      try {
        const [content, st] = await Promise.all([
          bridge.readExternalFile(norm),
          bridge.statExternalFile(norm).catch(() => null),
        ]);
        if (markdownPath.test(norm)) void prepareMath(content);
        if (st?.exists && st.mtimeMs > 0) {
          lastDiskMtimeRef.current.set(norm, st.mtimeMs);
        }
        const name = norm.split("/").pop() || norm;
        const tab: OpenTab = {
          id: `ext:${norm}`,
          relPath: norm,
          externalPath: norm,
          name,
          content,
          savedContent: content,
          dirty: false,
        };
        setTabs((prev) =>
          prev.some((t) => t.externalPath && t.externalPath.toLowerCase() === normLower)
            ? prev
            : [...prev, tab]
        );
        setActiveTabId(tab.id);
        setSelection({ kind: "none" });
        rememberRecentFile(norm);
        pushLog("fs", `外部打开 ${norm}`);
        return true;
      } catch (err) {
        pushToast(`无法打开文件：${String(err)}`, { tone: "warning" });
        return false;
      }
    },
    [pushLog, pushToast, rememberRecentFile, setSelection]
  );

  const loadWorkspacePath = useCallback(
    async (path: string, quiet = false) => {
      if (loadingWorkspaceRef.current) return false;
      loadingWorkspaceRef.current = true;
      try {
        if (writesRef.current.size) await Promise.all(writesRef.current.values());
        const savedHint = sessionsRef.current.find((s) => s.root === path);
        const prefetched = consumePrefetchedWorkspace(path);
        const fetchBundle = async () => {
          const res = await bridge.openWorkspaceBundle(
            path,
            savedHint ? savedHint.tabs.map((t) => t.path) : [],
            savedHint ? savedHint.tabs.length !== 0 : true
          );
          if (res.status !== "loaded") {
            throw new Error("工作区加载被待处理启动目标中断");
          }
          return res;
        };
        let bundle;
        if (prefetched) {
          try {
            const prefRes = await prefetched;
            bundle = prefRes.status === "loaded" ? prefRes : await fetchBundle();
          } catch {
            bundle = await fetchBundle();
          }
        } else {
          bundle = await fetchBundle();
        }
        const discovery = bundle.discovery;
        const wsRoot = discovery.workspaceRoot;
        const nodes = bundle.tree;
        const saved = sessionsRef.current.find((s) => s.root === wsRoot);
        const restored = await restoreTabs(
          nodes,
          saved,
          (p) => bridge.readMarkdownFile(p),
          bundle.files
        );
        if (restored.active && markdownPath.test(restored.active)) {
          void prepareMath(
            restored.tabs.find((tab) => tab.id === restored.active)?.content ?? ""
          );
        }
        disposeAllPinnedPopovers();
        for (const entry of autoSaveTimersRef.current.values()) {
          window.clearTimeout(entry.timer);
        }
        autoSaveTimersRef.current.clear();
        closedTabsRef.current = [];
        syncClosedTabState();
        setWrappedFiles(new Set());
        clearCtrlPeekCache();
        setPdfCacheNamespace(wsRoot);
        setThemeImageCacheNamespace(wsRoot);
        positionsRef.current = new Map(saved?.tabs.map((t) => [t.path, t.ratio]));
        onWorkspaceResetRef.current();
        setSelection({ kind: "none" });
        lastDiskMtimeRef.current.clear();
        pendingExternalRef.current.clear();
        notifyExternalConflictChange?.();
        setWorkspace(discovery);
        setTree(nodes);
        tabsRef.current = restored.tabs;
        activeTabIdRef.current = restored.active;
        activeTabRef.current = restored.tabs.find((t) => t.id === restored.active) ?? null;
        setTabs(restored.tabs);
        setActiveTabId(restored.active);
        checkRecoveryDrafts(restored.tabs, wsRoot);
        for (const tab of restored.tabs) {
          if (tab.isUntitled || tab.externalPath) continue;
          const rel = tab.relPath;
          void bridge
            .statFile(rel)
            .then((st) => {
              if (
                currentWorkspaceRef.current?.workspaceRoot === wsRoot &&
                st.exists &&
                st.mtimeMs > 0 &&
                !lastDiskMtimeRef.current.has(rel)
              ) {
                lastDiskMtimeRef.current.set(rel, st.mtimeMs);
              }
            })
            .catch(() => {});
        }
        setRecent((prev) => [wsRoot, ...prev.filter((p) => p !== wsRoot)].slice(0, recentLimit));
        pushLog("ws", wsRoot);
        return true;
      } catch (err) {
        if (!quiet) pushToast(`打开失败：${String(err)}`, { tone: "warning" });
        else {
          sessionsRef.current = sessionsRef.current.filter((s) => s.root !== path);
          writeSessions(sessionsRef.current);
          setRecent((prev) => prev.filter((p) => p !== path));
        }
        return false;
      } finally {
        loadingWorkspaceRef.current = false;
      }
    },
    [
      checkRecoveryDrafts,
      lastDiskMtimeRef,
      notifyExternalConflictChange,
      onWorkspaceResetRef,
      pendingExternalRef,
      pushLog,
      pushToast,
      setSelection,
      syncClosedTabState,
    ]
  );

  const openAbsFile = useCallback(
    async (
      absPath: string,
      openOpts?: { initialLaunch?: boolean; targetHint?: LaunchTarget | null }
    ) => {
      const norm = normalizePosixPath(absPath);
      const wsRoot = currentWorkspaceRef.current?.workspaceRoot;
      const inCurrentWs = toWorkspaceRelative(wsRoot, norm);
      if (inCurrentWs) {
        await openFile(inCurrentWs);
        return;
      }

      if (openOpts?.initialLaunch && !wsRoot) {
        const target = openOpts.targetHint ?? (await bridge.inspectLaunchPath(norm));
        if (target?.projectRoot) {
          const loaded = await loadWorkspacePath(target.projectRoot, false);
          if (loaded) {
            const rel = toWorkspaceRelative(target.projectRoot, norm);
            if (rel) {
              await openFile(rel);
              return;
            }
          }
        }
        // Standalone loose file launched directly: collapse sidebar temporarily without overwriting pref.
        collapseSidebarWithoutPersist();
      }

      await openExternalFile(norm);
    },
    [collapseSidebarWithoutPersist, loadWorkspacePath, openExternalFile, openFile]
  );

  const handleLaunchTargets = useCallback(
    async (targets: LaunchTarget[], isInitialLaunch: boolean) => {
      if (!targets.length) return;
      const dirs = targets.filter((t) => t.kind === "dir");
      const files = targets.filter((t) => t.kind === "file");

      if (dirs.length > 0) {
        const targetDir = dirs[dirs.length - 1].absPath;
        if (currentWorkspaceRef.current?.workspaceRoot !== targetDir) {
          if (!isInitialLaunch) {
            await runWithUnsavedGuardRef.current(async () => {
              await loadWorkspacePath(targetDir, false);
              for (let i = 0; i < files.length; i++) {
                await openAbsFile(files[i].absPath, {
                  initialLaunch: false,
                  targetHint: files[i],
                });
              }
            }, "切换工作区前保存未保存的更改？");
            return;
          }
          await loadWorkspacePath(targetDir, false);
        }
      }

      for (let i = 0; i < files.length; i++) {
        const fileTarget = files[i];
        await openAbsFile(fileTarget.absPath, {
          initialLaunch: isInitialLaunch && dirs.length === 0 && i === 0,
          targetHint: fileTarget,
        });
      }
    },
    [loadWorkspacePath, openAbsFile, pushToast]
  );

  const handleLaunchTargetsRef = useRef(handleLaunchTargets);
  useLayoutEffect(() => {
    handleLaunchTargetsRef.current = handleLaunchTargets;
  }, [handleLaunchTargets]);

  useEffect(() => {
    if (bootedRef.current) return;
    bootedRef.current = true;
    void (async () => {
      try {
        const pending = await bridge.takePendingLaunchTargets();
        if (pending.length > 0) {
          await handleLaunchTargetsRef.current(pending, true);
          return;
        }
        for (const session of initialSessions) {
          if (await loadWorkspacePath(session.root, true)) return;
        }
      } finally {
        bootCompletedRef.current = true;
        if (!currentWorkspaceRef.current) {
          checkRecoveryDrafts(tabsRef.current, null);
        }
        revealWindowOnce();
      }
    })();
  }, [checkRecoveryDrafts, initialSessions, loadWorkspacePath, revealWindowOnce]);

  // Listen for single-instance handoffs when double-clicking another .md or using Explorer context menu
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void bridge
      .onOpenTargets((targets) => {
        if (!disposed) {
          void handleLaunchTargetsRef.current(targets, false);
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Keep document bodies out of the session and avoid storage writes on every keystroke.
  const workspaceTabPaths = JSON.stringify(
    tabs.filter((tab) => !tab.externalPath && !tab.isUntitled).map((tab) => tab.relPath)
  );
  const tabKeys = JSON.stringify(tabs.map((tab) => tab.id));
  const histories = useMemo<SourceHistories>(() => new Map(), [root]);

  useEffect(() => {
    const open = new Set<string>(JSON.parse(tabKeys));
    for (const path of histories.keys()) if (!open.has(path)) histories.delete(path);
  }, [tabKeys, histories]);

  useEffect(() => {
    if (!root) return;
    const paths: string[] = JSON.parse(workspaceTabPaths);
    const activeWorkspaceTab = activeTabId && paths.includes(activeTabId) ? activeTabId : null;
    const save = () => {
      const wsTabs = paths.map((path) => ({ path, ratio: positionsRef.current.get(path) ?? 0 }));
      sessionsRef.current = [
        { root, tabs: wsTabs, active: activeWorkspaceTab },
        ...sessionsRef.current.filter((s) => s.root !== root),
      ].slice(0, recentLimit);
      writeSessions(sessionsRef.current);
    };
    save();
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [root, workspaceTabPaths, activeTabId]);

  useEffect(() => {
    if (!activeTabId) return;
    const host = editorMode === "wysiwyg" ? docScrollRef.current : sourceScroller;
    if (!host) return;
    const ratio = positionsRef.current.get(activeTabId) ?? 0;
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
      positionsRef.current.set(activeTabId, value);
      if (root) {
        const tab = sessionsRef.current
          .find((s) => s.root === root)
          ?.tabs.find((t) => t.path === activeTabId);
        if (tab) tab.ratio = value;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => writeSessions(sessionsRef.current), 160);
      }
    };
    const onUserScrollIntent = () => {
      if (settleActive) stopSettle();
    };
    // StrictMode may rebuild the editor DOM before the first paint. Ignore those resets.
    const frame = requestAnimationFrame(() => {
      restore();
      host.addEventListener("scroll", record, { passive: true });
      host.addEventListener("wheel", onUserScrollIntent, { passive: true });
      host.addEventListener("pointerdown", onUserScrollIntent, { passive: true });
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
      host.removeEventListener("wheel", onUserScrollIntent);
      host.removeEventListener("pointerdown", onUserScrollIntent);
      if (root) writeSessions(sessionsRef.current);
    };
  }, [root, activeTabId, editorMode, sourceScroller, docScrollRef]);

  useEffect(() => clearCtrlPeekCache(), [root, activeTabId]);

  const switchWorkspace = useCallback(
    (path: string, quiet: boolean) => {
      if (path === root) return;
      return runWithUnsavedGuardRef.current(
        () => loadWorkspacePath(path, quiet).then(() => {}),
        "切换工作区前保存未保存的更改？"
      );
    },
    [root, loadWorkspacePath]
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
        for (const [path, value] of [...positionsRef.current]) {
          if (path === oldRelPath || path.startsWith(prefix)) {
            positionsRef.current.delete(path);
            positionsRef.current.set(newRelPath + path.slice(oldRelPath.length), value);
          }
        }
        const renamedTabPairs: Array<[string, string]> = [];
        setTabs((prev) =>
          prev.map((t) => {
            if (t.isUntitled || t.externalPath) return t;
            if (t.relPath === oldRelPath) {
              const name = newRelPath.split("/").pop() || newRelPath;
              renamedTabPairs.push([t.id, newRelPath]);
              return { ...t, id: newRelPath, relPath: newRelPath, name };
            }
            if (t.relPath.startsWith(prefix)) {
              const nextPath = `${newRelPath}/${t.relPath.slice(prefix.length)}`;
              const name = nextPath.split("/").pop() || nextPath;
              renamedTabPairs.push([t.id, nextPath]);
              return { ...t, id: nextPath, relPath: nextPath, name };
            }
            return t;
          })
        );
        for (const [oldId, newId] of renamedTabPairs) {
          renamePinnedPopoversForTab(oldId, newId);
          const knownMtime = lastDiskMtimeRef.current.get(oldId);
          if (knownMtime !== undefined) {
            lastDiskMtimeRef.current.delete(oldId);
            lastDiskMtimeRef.current.set(newId, knownMtime);
          }
        }
        setActiveTabId((prev) => {
          const active = tabsRef.current.find((t) => t.id === prev);
          if (active && (active.isUntitled || active.externalPath)) return prev;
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
        const isDeletedWsTab = (t: OpenTab) =>
          !t.isUntitled && !t.externalPath && (t.relPath === relPath || t.relPath.startsWith(prefix));
        const removedTabs = tabsRef.current.filter(isDeletedWsTab);
        for (const t of removedTabs) {
          disposePinnedPopoversForDoc(t.id);
          pendingExternalRef.current.delete(t.relPath);
          lastDiskMtimeRef.current.delete(t.relPath);
        }
        const nextTabs = tabsRef.current.filter((t) => !isDeletedWsTab(t));
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        const curActive = activeTabIdRef.current;
        if (curActive && removedTabs.some((t) => t.id === curActive)) {
          const nextActiveId = nextTabs.length > 0 ? nextTabs[nextTabs.length - 1].id : null;
          activeTabIdRef.current = nextActiveId;
          setActiveTabId(nextActiveId);
        }
        pushToast(`已删除 ${relPath}`, { tone: "info", ms: 2200 });
        pushLog("fs", `删除 ${relPath}`);
      } catch (err) {
        pushToast(`删除失败：${String(err)}`, { tone: "warning" });
      }
    },
    [pushToast, pushLog]
  );

  const handleDocChange = useCallback((nextContent: string, sourceDocKey?: string) => {
    const curTabs = tabsRef.current;
    let targetTab: OpenTab | undefined;
    if (sourceDocKey) {
      targetTab = curTabs.find(
        (t) => (t.isUntitled ? t.id : t.relPath) === sourceDocKey || t.id === sourceDocKey
      );
    }
    if (!targetTab) {
      const aid = activeTabIdRef.current;
      if (!aid) return;
      targetTab =
        activeTabRef.current?.id === aid
          ? activeTabRef.current
          : curTabs.find((t) => t.id === aid);
    }
    if (!targetTab) return;
    const targetId = targetTab.id;
    invalidateCtrlPeekCache();
    const updateTab = (prev: OpenTab[]) =>
      prev.map((t) =>
        t.id === targetId
          ? { ...t, content: nextContent, dirty: nextContent !== t.savedContent }
          : t
      );
    tabsRef.current = updateTab(tabsRef.current);
    if (activeTabRef.current?.id === targetId) {
      activeTabRef.current = {
        ...activeTabRef.current,
        content: nextContent,
        dirty: nextContent !== activeTabRef.current.savedContent,
      };
    }
    setTabs(updateTab);
  }, []);

  const handleSaveAs = useCallback(
    async (explicitTab?: OpenTab): Promise<OpenTab | null> => {
      if (!explicitTab || explicitTab.id === activeTabRef.current?.id) {
        editorHandleRef.current?.flushPendingChanges();
        sourceHandleRef?.current?.flushPendingChanges();
      }
      const tab = explicitTab
        ? tabsRef.current.find((t) => t.id === explicitTab.id) ?? explicitTab
        : activeTabRef.current;
      if (!tab) return null;
      const defaultName =
        tab.name.endsWith(".md") || tab.name.includes(".") ? tab.name : `${tab.name}.md`;
      const chosen = await bridge.saveFileDialog(defaultName);
      if (!chosen) return null;
      try {
        const savedAbs = await bridge.writeExternalFile(chosen, tab.content);
        const normAbs = normalizePosixPath(savedAbs);
        const st = await bridge.statExternalFile(normAbs).catch(() => null);
        const wsRoot = currentWorkspaceRef.current?.workspaceRoot;
        const relInWs = toWorkspaceRelative(wsRoot, normAbs);
        const nextName = normAbs.split("/").pop() || tab.name;

        let nextId: string;
        let nextRelPath: string;
        let nextExternalPath: string | undefined;
        if (relInWs) {
          nextId = relInWs;
          nextRelPath = relInWs;
          nextExternalPath = undefined;
          void bridge.listWorkspaceTree().then(setTree).catch(() => {});
        } else {
          nextId = `ext:${normAbs}`;
          nextRelPath = normAbs;
          nextExternalPath = normAbs;
        }

        if (st?.exists) lastDiskMtimeRef.current.set(nextRelPath, st.mtimeMs);
        pendingExternalRef.current.delete(tab.relPath);
        pendingExternalRef.current.delete(nextRelPath);
        notifyExternalConflictChange?.();

        if (nextId !== tab.id && tabsRef.current.some((t) => t.id === nextId)) {
          disposePinnedPopoversForDoc(nextId);
        }
        renamePinnedPopoversForTab(tab.id, nextId);

        const updatedTab: OpenTab = {
          ...tab,
          id: nextId,
          relPath: nextRelPath,
          name: nextName,
          externalPath: nextExternalPath,
          isUntitled: false,
          savedContent: tab.content,
          dirty: false,
        };

        const applyUpdate = (prev: OpenTab[]) =>
          prev
            .filter((t) => t.id === tab.id || t.id !== nextId)
            .map((t) =>
              t.id === tab.id
                ? { ...updatedTab, content: t.content, dirty: t.content !== tab.content }
                : t
            );
        tabsRef.current = applyUpdate(tabsRef.current);
        setTabs(applyUpdate);
        if (activeTabIdRef.current === tab.id) {
          activeTabIdRef.current = nextId;
          activeTabRef.current = tabsRef.current.find((t) => t.id === nextId) ?? updatedTab;
          setActiveTabId(nextId);
        }
        rememberRecentFile(normAbs);
        pushToast(`已保存为 ${nextName}`, { tone: "success", ms: 2000 });
        pushLog("fs", `另存为 ${normAbs}`);
        return updatedTab;
      } catch (err) {
        pushToast(`保存失败：${String(err)}`, { tone: "warning" });
        return null;
      }
    },
    [
      editorHandleRef,
      lastDiskMtimeRef,
      notifyExternalConflictChange,
      pendingExternalRef,
      pushLog,
      pushToast,
      rememberRecentFile,
    ]
  );

  const handleSave = useCallback(
    async (silent = false, explicitTab?: OpenTab): Promise<OpenTab | null> => {
      if (!explicitTab || explicitTab.id === activeTabRef.current?.id) {
        editorHandleRef.current?.flushPendingChanges();
        sourceHandleRef?.current?.flushPendingChanges();
      }
      const tab = explicitTab
        ? tabsRef.current.find((t) => t.id === explicitTab.id) ?? explicitTab
        : activeTabRef.current;
      if (!tab || loadingWorkspaceRef.current) return null;
      if (tab.isUntitled) {
        if (silent) return null;
        return handleSaveAs(tab);
      }

      const path = tab.externalPath ?? tab.relPath;
      if (!silent && pendingExternalRef.current.has(path)) {
        onOpenExternalConflictRef?.current?.(tab);
        pushToast("文件已在外部修改，请先按块审查或选择保留本地", {
          tone: "warning",
          ms: 4500,
        });
        return null;
      }

      const isExternal = Boolean(tab.externalPath);
      const previous = writesRef.current.get(path);
      const savedWorkspace = currentWorkspaceRef.current;
      let savedTab: OpenTab | null = null;
      const write = async () => {
        if (!isExternal && currentWorkspaceRef.current !== savedWorkspace) return;
        if (isExternal) {
          await bridge.writeExternalFile(path, tab.content);
          const st = await bridge.statExternalFile(path).catch(() => null);
          pendingExternalRef.current.delete(path);
          notifyExternalConflictChange?.();
          if (st?.exists) lastDiskMtimeRef.current.set(path, st.mtimeMs);
        } else {
          await bridge.writeMarkdownFile(path, tab.content);
          const st = await bridge.statFile(path).catch(() => null);
          if (currentWorkspaceRef.current !== savedWorkspace) return;
          pendingExternalRef.current.delete(path);
          notifyExternalConflictChange?.();
          if (st?.exists) lastDiskMtimeRef.current.set(path, st.mtimeMs);
        }
        const applySaved = (prev: OpenTab[]) =>
          prev.map((t) =>
            t.id === tab.id
              ? { ...t, savedContent: tab.content, dirty: t.content !== tab.content }
              : t
          );
        tabsRef.current = applySaved(tabsRef.current);
        if (activeTabRef.current?.id === tab.id) {
          activeTabRef.current =
            tabsRef.current.find((t) => t.id === tab.id) ?? activeTabRef.current;
        }
        setTabs(applySaved);
        savedTab = { ...tab, savedContent: tab.content, dirty: false };
        if (!silent) {
          pushToast(`已保存 ${tab.name}`, { tone: "success", ms: 1800 });
        }
        pushLog("fs", `${silent ? "自动保存" : "保存"} ${path}`);
      };
      const pending = previous ? previous.then(write, write) : write();
      writesRef.current.set(path, pending);
      try {
        await pending;
      } catch (err) {
        pushLog("fs", `保存失败 ${path}: ${String(err)}`);
        pushToast(
          silent ? `自动保存失败（${tab.name}）：${String(err)}` : `保存失败：${String(err)}`,
          { tone: "warning", ms: 5000 }
        );
      } finally {
        if (writesRef.current.get(path) === pending) writesRef.current.delete(path);
      }
      return savedTab;
    },
    [
      editorHandleRef,
      handleSaveAs,
      lastDiskMtimeRef,
      notifyExternalConflictChange,
      onOpenExternalConflictRef,
      pendingExternalRef,
      pushToast,
      pushLog,
    ]
  );

  // Per-tab quiet background auto-save (2.5s debounce): switching away from a dirty tab
  // never cancels its pending auto-save.
  useEffect(() => {
    const timers = autoSaveTimersRef.current;
    if (!autoSaveEnabled) {
      for (const entry of timers.values()) window.clearTimeout(entry.timer);
      timers.clear();
      return;
    }

    const eligibleIds = new Set<string>();
    for (const tab of tabs) {
      if (!tab.dirty || tab.isUntitled) continue;
      const path = tab.externalPath ?? tab.relPath;
      if (pendingExternalRef.current.has(path)) continue;
      eligibleIds.add(tab.id);
      const existing = timers.get(tab.id);
      if (existing && existing.content === tab.content) continue;
      if (existing) window.clearTimeout(existing.timer);
      const targetId = tab.id;
      const expectedContent = tab.content;
      const timer = window.setTimeout(() => {
        timers.delete(targetId);
        const latest =
          activeTabRef.current?.id === targetId
            ? activeTabRef.current
            : tabsRef.current.find((t) => t.id === targetId);
        if (
          latest?.dirty &&
          !latest.isUntitled &&
          !pendingExternalRef.current.has(latest.externalPath ?? latest.relPath) &&
          latest.content === expectedContent
        ) {
          void handleSave(true, latest);
        }
      }, AUTO_SAVE_DEBOUNCE_MS);
      timers.set(targetId, { timer, content: expectedContent });
    }

    for (const [id, entry] of [...timers.entries()]) {
      if (!eligibleIds.has(id)) {
        window.clearTimeout(entry.timer);
        timers.delete(id);
      }
    }
  }, [autoSaveEnabled, tabs, externalConflictVersion, handleSave, pendingExternalRef]);

  useEffect(() => {
    const timers = autoSaveTimersRef.current;
    return () => {
      for (const entry of timers.values()) window.clearTimeout(entry.timer);
      timers.clear();
    };
  }, []);

  // Debounced crash-recovery draft persistence off the active input path (never wipes un-recovered crash drafts)
  useEffect(() => {
    if (!bootCompletedRef.current) return;
    let idleId: number | null = null;
    const persistDrafts = () => {
      idleId = null;
      const wsRoot = currentWorkspaceRef.current?.workspaceRoot ?? null;
      const unrecovered = recoveryDraftsRef.current;
      if (unrecovered.length === 0) {
        syncRecoveryDraftsForScope(tabsRef.current, wsRoot);
      } else {
        const dirtyNow = tabsRef.current.filter(
          (t) => t.dirty && (!t.isUntitled || t.content.trim().length > 0) && t.content !== t.savedContent
        );
        if (dirtyNow.length > 0) {
          const existing = readRecoveryDrafts();
          const now = Date.now();
          const merged = new Map<string, DraftRecord>();
          for (const d of existing) {
            merged.set(`${d.workspaceRoot ?? ""}::${d.id}`, d);
          }
          for (const t of dirtyNow) {
            const scopeRoot = t.isUntitled || t.externalPath ? null : wsRoot;
            merged.set(`${scopeRoot ?? ""}::${t.id}`, {
              id: t.id,
              relPath: t.relPath,
              name: t.name,
              content: t.content,
              workspaceRoot: scopeRoot,
              externalPath: t.externalPath,
              isUntitled: t.isUntitled,
              updatedAt: now,
            });
          }
          writeRecoveryDrafts(Array.from(merged.values()));
        }
      }
    };
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(persistDrafts, { timeout: 2000 });
      } else {
        persistDrafts();
      }
    }, 1200);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [tabs, root]);

  const handleRecoverDrafts = useCallback(async () => {
    const toRecover = recoveryDraftsRef.current;
    if (toRecover.length === 0) return;
    removeRecoveryDrafts(toRecover);
    recoveryDraftsRef.current = [];
    setRecoveryDrafts([]);

    let firstRecoveredId: string | null = null;
    let recoveredCount = 0;

    for (const draft of toRecover) {
      if (draft.isUntitled) {
        const m = draft.id.match(/^untitled:(\d+)$/);
        if (m) {
          untitledSeqRef.current = Math.max(untitledSeqRef.current, Number(m[1]));
        }
        const existing = tabsRef.current.find((t) => t.id === draft.id);
        const tabId = existing ? `untitled:${++untitledSeqRef.current}` : draft.id;
        const nextTab: OpenTab = {
          id: tabId,
          relPath: draft.name,
          name: draft.name,
          content: draft.content,
          savedContent: "",
          dirty: true,
          isUntitled: true,
        };
        tabsRef.current = [...tabsRef.current, nextTab];
        setTabs((prev) => [...prev, nextTab]);
        if (!firstRecoveredId) firstRecoveredId = tabId;
        recoveredCount += 1;
        continue;
      }

      if (draft.externalPath) {
        const ok = await openExternalFile(draft.externalPath);
        if (!ok) continue;
        const normLower = draft.externalPath.toLowerCase();
        const target = tabsRef.current.find(
          (t) => t.externalPath && t.externalPath.toLowerCase() === normLower
        );
        if (target) {
          handleDocChange(draft.content, target.id);
          if (!firstRecoveredId) firstRecoveredId = target.id;
          recoveredCount += 1;
        }
        continue;
      }

      await openFile(draft.relPath);
      const target = tabsRef.current.find(
        (t) => !t.externalPath && !t.isUntitled && t.relPath === draft.relPath
      );
      if (target) {
        handleDocChange(draft.content, target.id);
        if (!firstRecoveredId) firstRecoveredId = target.id;
        recoveredCount += 1;
      }
    }

    if (firstRecoveredId) {
      setActiveTabId(firstRecoveredId);
      setSelection({ kind: "none" });
    }
    if (recoveredCount > 0) {
      pushToast(`已恢复 ${recoveredCount} 份未保存草稿`, { tone: "success", ms: 3200 });
      pushLog("fs", `恢复草稿 ${recoveredCount} 份`);
    }
  }, [handleDocChange, openExternalFile, openFile, pushLog, pushToast, setSelection]);

  useLayoutEffect(() => {
    handleRecoverDraftsRef.current = handleRecoverDrafts;
  }, [handleRecoverDrafts]);

  const handleDismissRecoveryDrafts = useCallback(() => {
    const toDrop = recoveryDraftsRef.current;
    if (toDrop.length === 0) return;
    removeRecoveryDrafts(toDrop);
    recoveryDraftsRef.current = [];
    setRecoveryDrafts([]);
    pushLog("fs", `忽略未恢复草稿 ${toDrop.length} 份`);
  }, [pushLog]);

  const runWithUnsavedGuard = useCallback(
    async (action: () => Promise<void> | void, confirmTitle: string) => {
      editorHandleRef.current?.flushPendingChanges();
      sourceHandleRef?.current?.flushPendingChanges();
      const curTabs = tabsRef.current;
      const hasConflict = (t: OpenTab) =>
        pendingExternalRef.current.has(t.externalPath ?? t.relPath);
      const savableDirty = autoSaveEnabled
        ? curTabs.filter((t) => t.dirty && !t.isUntitled && !hasConflict(t))
        : [];
      for (const t of savableDirty) {
        await handleSave(true, t);
      }
      if (writesRef.current.size > 0) {
        await Promise.allSettled(writesRef.current.values());
      }
      const remaining = tabsRef.current.filter((t) => t.dirty);
      if (remaining.length === 0) {
        await action();
        return;
      }
      setCloseConfirm({
        title: confirmTitle,
        description: `以下 ${remaining.length} 份文档有未保存的内容：`,
        files: remaining.map((t) => t.name),
        onSaveAndContinue: () => {
          setCloseConfirm(null);
          void (async () => {
            for (const t of remaining) {
              const saved = await handleSave(false, t);
              if (!saved) return;
            }
            await action();
          })();
        },
        onDiscardAndContinue: () => {
          setCloseConfirm(null);
          void action();
        },
      });
    },
    [autoSaveEnabled, editorHandleRef, handleSave, pendingExternalRef, setCloseConfirm]
  );

  useLayoutEffect(() => {
    runWithUnsavedGuardRef.current = runWithUnsavedGuard;
  }, [runWithUnsavedGuard]);

  const handleNewUntitledTab = useCallback(() => {
    untitledSeqRef.current += 1;
    const seq = untitledSeqRef.current;
    const id = `untitled:${seq}`;
    const name = seq === 1 ? "未命名.md" : `未命名-${seq}.md`;
    const tab: OpenTab = {
      id,
      relPath: name,
      name,
      content: "",
      savedContent: "",
      dirty: false,
      isUntitled: true,
    };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(id);
    setEditorMode("wysiwyg");
    setSelection({ kind: "none" });
    requestAnimationFrame(() => editorHandleRef.current?.focus());
  }, [editorHandleRef, setEditorMode, setSelection]);

  const handleOpenFileDialog = useCallback(async () => {
    const picked = await bridge.openFileDialog();
    for (const absPath of picked) {
      await openAbsFile(absPath);
    }
  }, [openAbsFile]);

  const handleRevealInExplorer = useCallback(
    (path: string) => {
      void bridge.revealInExplorer(path).catch((err) => {
        pushToast(`无法打开资源管理器：${String(err)}`, { tone: "warning" });
      });
    },
    [pushToast]
  );

  const handleSwitchTabToFolder = useCallback(
    async (tab: TopBarTab) => {
      if (!tab.externalPath) return;
      const target = await bridge.inspectLaunchPath(tab.externalPath);
      const nextRoot = target?.projectRoot || target?.parentDir;
      if (!nextRoot) return;
      await runWithUnsavedGuard(async () => {
        const loaded = await loadWorkspacePath(nextRoot, false);
        if (loaded && tab.externalPath) {
          const rel = toWorkspaceRelative(nextRoot, tab.externalPath);
          if (rel) await openFile(rel);
        }
      }, "切换工作区前保存未保存的更改？");
    },
    [loadWorkspacePath, openFile, runWithUnsavedGuard]
  );

  const finalizeCloseTab = useCallback(
    (closing: OpenTab | undefined, id: string) => {
      const pendingTimer = autoSaveTimersRef.current.get(id);
      if (pendingTimer) {
        window.clearTimeout(pendingTimer.timer);
        autoSaveTimersRef.current.delete(id);
      }
      if (closing) {
        closedTabsRef.current = [
          closing,
          ...closedTabsRef.current.filter((t) => t.id !== closing.id),
        ].slice(0, 15);
        syncClosedTabState();
      }
      pendingExternalRef.current.delete(closing?.externalPath ?? closing?.relPath ?? id);
      notifyExternalConflictChange?.();
      disposePinnedPopoversForDoc(id);
      const nextTabs = tabsRef.current.filter((t) => t.id !== id);
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      if (activeTabIdRef.current === id) {
        const nextActiveId = nextTabs.length > 0 ? nextTabs[nextTabs.length - 1].id : null;
        activeTabIdRef.current = nextActiveId;
        activeTabRef.current = nextTabs.find((t) => t.id === nextActiveId) ?? null;
        setActiveTabId(nextActiveId);
      }
    },
    [notifyExternalConflictChange, pendingExternalRef, syncClosedTabState]
  );

  const handleCloseTab = useCallback(
    (id: string) => {
      if (activeTabIdRef.current === id) {
        editorHandleRef.current?.flushPendingChanges();
        sourceHandleRef?.current?.flushPendingChanges();
      }
      const closing =
        activeTabRef.current?.id === id
          ? activeTabRef.current
          : tabsRef.current.find((t) => t.id === id);
      if (!closing) return;

      if (closing.isUntitled && closing.dirty && closing.content.trim().length > 0) {
        setCloseConfirm({
          title: `保存未命名文档 ${closing.name}？`,
          description: "该文档尚未保存到磁盘，直接关闭将会丢失内容。",
          files: [closing.name],
          onSaveAndContinue: () => {
            setCloseConfirm(null);
            void handleSave(false, closing).then((savedTab) => {
              if (savedTab) finalizeCloseTab({ ...savedTab, dirty: false }, savedTab.id);
            });
          },
          onDiscardAndContinue: () => {
            setCloseConfirm(null);
            finalizeCloseTab(closing, id);
          },
        });
        return;
      }

      if (!closing.isUntitled && closing.dirty) {
        const path = closing.externalPath ?? closing.relPath;
        if (pendingExternalRef.current.has(path)) {
          setActiveTabId(closing.id);
          onOpenExternalConflictRef?.current?.(closing);
          pushToast("该文档存在外部变更冲突，请先处理后再关闭", {
            tone: "warning",
            ms: 4000,
          });
          return;
        }
        if (autoSaveEnabled) {
          void handleSave(true, closing).then((savedTab) => {
            if (savedTab) finalizeCloseTab({ ...savedTab, dirty: false }, savedTab.id);
          });
          return;
        }
      }

      finalizeCloseTab(closing, id);

      if (closing.dirty) {
        pushToast(`已关闭 ${closing.name}（未保存）`, {
          actionLabel: "恢复",
          tone: "warning",
          ms: 7000,
          onAction: () => {
            closedTabsRef.current = closedTabsRef.current.filter((t) => t.id !== closing.id);
            syncClosedTabState();
            setTabs((prev) => (prev.some((t) => t.id === closing.id) ? prev : [...prev, closing]));
            setActiveTabId(closing.id);
          },
        });
      }
    },
    [
      autoSaveEnabled,
      editorHandleRef,
      finalizeCloseTab,
      handleSave,
      onOpenExternalConflictRef,
      pendingExternalRef,
      pushToast,
      setCloseConfirm,
      syncClosedTabState,
    ]
  );

  const handleReopenClosedTab = useCallback(() => {
    const last = closedTabsRef.current.shift();
    syncClosedTabState();
    if (!last) return;
    if (last.isUntitled || last.dirty) {
      setTabs((prev) => (prev.some((t) => t.id === last.id) ? prev : [...prev, last]));
      setActiveTabId(last.id);
    } else if (last.externalPath) {
      void openExternalFile(last.externalPath);
    } else {
      void openFile(last.relPath);
    }
  }, [openExternalFile, openFile, syncClosedTabState]);

  const handleCycleTab = useCallback(
    (delta: number) => {
      editorHandleRef.current?.flushPendingChanges();
      sourceHandleRef?.current?.flushPendingChanges();
      const list = tabsRef.current;
      if (list.length < 2) return;
      const idx = list.findIndex((t) => t.id === activeTabIdRef.current);
      const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
      setActiveTabId(list[nextIdx].id);
      setSelection({ kind: "none" });
    },
    [editorHandleRef, setSelection]
  );

  const handleCloseOtherTabs = useCallback(
    (keepId: string) => {
      editorHandleRef.current?.flushPendingChanges();
      sourceHandleRef?.current?.flushPendingChanges();
      const snapshot = tabsRef.current.map((t) =>
        activeTabRef.current?.id === t.id ? activeTabRef.current : t
      );
      const others = snapshot.filter((t) => t.id !== keepId);
      if (others.length === 0) return;

      const executeClose = (closingTabs: OpenTab[], notifyDirty: boolean) => {
        const closingIds = new Set(closingTabs.map((t) => t.id));
        closedTabsRef.current = [
          ...closingTabs.slice().reverse(),
          ...closedTabsRef.current.filter((t) => !closingIds.has(t.id)),
        ].slice(0, 15);
        syncClosedTabState();
        for (const t of closingTabs) {
          const pendingTimer = autoSaveTimersRef.current.get(t.id);
          if (pendingTimer) {
            window.clearTimeout(pendingTimer.timer);
            autoSaveTimersRef.current.delete(t.id);
          }
          pendingExternalRef.current.delete(t.externalPath ?? t.relPath ?? t.id);
          disposePinnedPopoversForDoc(t.id);
        }
        notifyExternalConflictChange?.();
        const nextTabs = tabsRef.current.filter((t) => !closingIds.has(t.id));
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        activeTabIdRef.current = keepId;
        activeTabRef.current = nextTabs.find((t) => t.id === keepId) ?? null;
        setActiveTabId(keepId);

        const dirtyClosed = closingTabs.filter((t) => t.dirty);
        if (notifyDirty && dirtyClosed.length > 0) {
          pushToast(`已关闭 ${dirtyClosed.length} 个未保存标签页`, {
            actionLabel: "恢复",
            tone: "warning",
            ms: 7000,
            onAction: () => {
              const restoreIds = new Set(dirtyClosed.map((t) => t.id));
              closedTabsRef.current = closedTabsRef.current.filter((t) => !restoreIds.has(t.id));
              syncClosedTabState();
              setTabs((prev) => {
                const existing = new Set(prev.map((t) => t.id));
                const added = dirtyClosed.filter((t) => !existing.has(t.id));
                return added.length > 0 ? [...prev, ...added] : prev;
              });
              setActiveTabId(dirtyClosed[dirtyClosed.length - 1].id);
            },
          });
        }
      };

      const conflictDirty = others.filter(
        (t) => !t.isUntitled && t.dirty && pendingExternalRef.current.has(t.externalPath ?? t.relPath)
      );
      if (conflictDirty.length > 0) {
        setActiveTabId(conflictDirty[0].id);
        onOpenExternalConflictRef?.current?.(conflictDirty[0]);
        pushToast("存在未处理的外部变更冲突，请先处理后再关闭其他标签页", {
          tone: "warning",
          ms: 4000,
        });
        return;
      }

      const saveAutoSavableOthers = async (list: OpenTab[]): Promise<OpenTab[] | null> => {
        if (!autoSaveEnabled) return list;
        const result: OpenTab[] = [];
        for (const t of list) {
          if (!t.isUntitled && t.dirty) {
            const saved = await handleSave(true, t);
            if (!saved) return null;
            result.push({ ...saved, dirty: false });
          } else {
            result.push(t);
          }
        }
        return result;
      };

      const untitledDirty = others.filter(
        (t) => t.isUntitled && t.dirty && t.content.trim().length > 0
      );
      if (untitledDirty.length > 0) {
        setCloseConfirm({
          title: `保存 ${untitledDirty.length} 个未命名文档？`,
          description: "以下文档尚未保存到磁盘，直接关闭其他标签将会丢失内容。",
          files: untitledDirty.map((t) => t.name),
          onSaveAndContinue: () => {
            setCloseConfirm(null);
            void (async () => {
              const savedByOldId = new Map<string, OpenTab>();
              for (const tab of untitledDirty) {
                const savedTab = await handleSave(false, tab);
                if (!savedTab) return;
                savedByOldId.set(tab.id, savedTab);
              }
              const mapped = others
                .map((t) => {
                  const saved = savedByOldId.get(t.id);
                  return saved ? { ...saved, dirty: false } : t;
                })
                .filter((t) => t.id !== keepId);
              const finalized = await saveAutoSavableOthers(mapped);
              if (finalized) executeClose(finalized, true);
            })();
          },
          onDiscardAndContinue: () => {
            setCloseConfirm(null);
            void (async () => {
              const finalized = await saveAutoSavableOthers(others);
              if (finalized) executeClose(finalized, true);
            })();
          },
        });
        return;
      }

      void (async () => {
        const finalized = await saveAutoSavableOthers(others);
        if (finalized) executeClose(finalized, true);
      })();
    },
    [
      autoSaveEnabled,
      editorHandleRef,
      handleSave,
      notifyExternalConflictChange,
      onOpenExternalConflictRef,
      pendingExternalRef,
      pushToast,
      setCloseConfirm,
      syncClosedTabState,
    ]
  );

  const handleMoveTab = useCallback((id: string, to: number) => {
    setTabs((prev) => {
      const from = prev.findIndex((tab) => tab.id === id);
      if (from < 0 || to < 0 || to >= prev.length || from === to) return prev;
      const next = prev.slice();
      next.splice(from, 1);
      next.splice(to, 0, prev[from]);
      return next;
    });
  }, []);

  const handleSelectTab = useCallback(
    (id: string) => {
      if (activeTabIdRef.current && activeTabIdRef.current !== id) {
        editorHandleRef.current?.flushPendingChanges();
        sourceHandleRef?.current?.flushPendingChanges();
      }
      setActiveTabId(id);
      setSelection({ kind: "none" });
    },
    [editorHandleRef, setSelection]
  );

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
          p.dirty === tabs[i].dirty &&
          p.externalPath === tabs[i].externalPath &&
          p.isUntitled === tabs[i].isUntitled
      )
    ) {
      return prev;
    }
    const next = tabs.map((t) => ({
      id: t.id,
      relPath: t.relPath,
      name: t.name,
      dirty: t.dirty,
      externalPath: t.externalPath,
      isUntitled: t.isUntitled,
    }));
    prevTabHeadersRef.current = next;
    return next;
  }, [tabs]);

  return {
    workspace,
    setWorkspace,
    root,
    tree,
    setTree,
    tabs,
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
    treeRef,
    activeTabRef,
    activeTabIdRef,
    currentWorkspaceRef,
    writesRef,
    handleLaunchTargetsRef,
    openFile,
    openExternalFile,
    loadWorkspacePath,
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
  };
}
