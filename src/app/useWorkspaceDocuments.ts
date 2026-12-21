import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clearCtrlPeekCache, invalidateCtrlPeekCache } from "@/codeblock/ctrlHoverPeek";
import type { ProseMirrorEditorHandle } from "@/editor/ProseMirrorEditor";
import type { SourceHistories } from "@/editor/SourceEditor";
import type { CloseConfirmState } from "@/layout/CloseConfirmModal";
import type { TopBarTab } from "@/layout/TopBar";
import { consumePrefetchedWorkspace } from "@/services/bootWorkspace";
import { bridge } from "@/services/bridge";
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
import { disposePinnedPopoversForDoc } from "@/utils/tabPopoverStore";
import { prepareMath } from "@/viewers/MathNodeView";
import type { PushLogFn, PushToastFn } from "./usePreferencesAndToasts";

export interface UseWorkspaceDocumentsOptions {
  autoSaveEnabled: boolean;
  markdownMode: EditorMode;
  setEditorMode: React.Dispatch<React.SetStateAction<EditorMode>>;
  sourceScroller: HTMLElement | null;
  docScrollRef: React.MutableRefObject<HTMLDivElement | null>;
  editorHandleRef: React.MutableRefObject<ProseMirrorEditorHandle | null>;
  pendingExternalRef: React.MutableRefObject<Map<string, string>>;
  lastDiskMtimeRef: React.MutableRefObject<Map<string, number>>;
  onWorkspaceResetRef: React.MutableRefObject<() => void>;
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
    pendingExternalRef,
    lastDiskMtimeRef,
    onWorkspaceResetRef,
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

  const [initialSessions] = useState(readSessions);
  const sessionsRef = useRef(initialSessions);
  const [recent, setRecent] = useState(() => initialSessions.map((s) => s.root));
  const writesRef = useRef(new Map<string, Promise<void>>());
  const loadingWorkspaceRef = useRef(false);
  const bootedRef = useRef(false);
  const positionsRef = useRef(new Map<string, number>());
  const untitledSeqRef = useRef(0);
  const closedTabsRef = useRef<OpenTab[]>([]);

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
  });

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
        const content = await bridge.readExternalFile(norm);
        if (markdownPath.test(norm)) await prepareMath(content);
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
        let bundle;
        if (prefetched) {
          try {
            bundle = await prefetched;
          } catch {
            bundle = await bridge.openWorkspaceBundle(
              path,
              savedHint ? savedHint.tabs.map((t) => t.path) : [],
              savedHint ? savedHint.tabs.length !== 0 : true
            );
          }
        } else {
          bundle = await bridge.openWorkspaceBundle(
            path,
            savedHint ? savedHint.tabs.map((t) => t.path) : [],
            savedHint ? savedHint.tabs.length !== 0 : true
          );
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
          await prepareMath(
            restored.tabs.find((tab) => tab.id === restored.active)?.content ?? ""
          );
        }
        setWrappedFiles(new Set());
        clearCtrlPeekCache();
        positionsRef.current = new Map(saved?.tabs.map((t) => [t.path, t.ratio]));
        onWorkspaceResetRef.current();
        setSelection({ kind: "none" });
        lastDiskMtimeRef.current.clear();
        pendingExternalRef.current.clear();
        setWorkspace(discovery);
        setTree(nodes);
        setTabs(restored.tabs);
        setActiveTabId(restored.active);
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
    [lastDiskMtimeRef, onWorkspaceResetRef, pendingExternalRef, pushLog, pushToast, setSelection]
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
          const hasDirty = tabsRef.current.some((t) => t.dirty);
          if (hasDirty && !isInitialLaunch) {
            pushToast("当前有未保存文档，请先保存后再切换工作区目录", { tone: "warning" });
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
        revealWindowOnce();
      }
    })();
  }, [initialSessions, loadWorkspacePath, revealWindowOnce]);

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
    if (!root || !activeTabId) return;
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
      const tab = sessionsRef.current
        .find((s) => s.root === root)
        ?.tabs.find((t) => t.path === activeTabId);
      if (tab) tab.ratio = value;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => writeSessions(sessionsRef.current), 160);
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
      writeSessions(sessionsRef.current);
    };
  }, [root, activeTabId, editorMode, sourceScroller, docScrollRef]);

  useEffect(() => clearCtrlPeekCache(), [root, activeTabId]);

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
        for (const [path, value] of [...positionsRef.current]) {
          if (path === oldRelPath || path.startsWith(prefix)) {
            positionsRef.current.delete(path);
            positionsRef.current.set(newRelPath + path.slice(oldRelPath.length), value);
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
        const nextTabs = tabsRef.current.filter(
          (t) => t.relPath !== relPath && !t.relPath.startsWith(prefix)
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        const curActive = activeTabIdRef.current;
        if (curActive === relPath || (curActive && curActive.startsWith(prefix))) {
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

  const handleDocChange = useCallback(
    (nextContent: string) => {
      if (!activeTabId) return;
      invalidateCtrlPeekCache();
      const tab = activeTabRef.current;
      if (tab?.id === activeTabId) {
        activeTabRef.current = {
          ...tab,
          content: nextContent,
          dirty: nextContent !== tab.savedContent,
        };
      }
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

  const handleSaveAs = useCallback(
    async (explicitTab?: OpenTab): Promise<boolean> => {
      const tab = explicitTab ?? activeTabRef.current;
      if (!tab) return false;
      const defaultName =
        tab.name.endsWith(".md") || tab.name.includes(".") ? tab.name : `${tab.name}.md`;
      const chosen = await bridge.saveFileDialog(defaultName);
      if (!chosen) return false;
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

        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? {
                  ...t,
                  id: nextId,
                  relPath: nextRelPath,
                  name: nextName,
                  externalPath: nextExternalPath,
                  isUntitled: false,
                  savedContent: tab.content,
                  dirty: t.content !== tab.content,
                }
              : t
          )
        );
        if (activeTabIdRef.current === tab.id) {
          setActiveTabId(nextId);
        }
        rememberRecentFile(normAbs);
        pushToast(`已保存为 ${nextName}`, { tone: "success", ms: 2000 });
        pushLog("fs", `另存为 ${normAbs}`);
        return true;
      } catch (err) {
        pushToast(`保存失败：${String(err)}`, { tone: "warning" });
        return false;
      }
    },
    [lastDiskMtimeRef, pendingExternalRef, pushLog, pushToast, rememberRecentFile]
  );

  const handleSave = useCallback(
    async (silent = false, explicitTab?: OpenTab): Promise<boolean> => {
      const tab = explicitTab ?? activeTabRef.current;
      if (!tab || loadingWorkspaceRef.current) return false;
      if (tab.isUntitled) {
        if (silent) return false;
        return handleSaveAs(tab);
      }

      const path = tab.externalPath ?? tab.relPath;
      const isExternal = Boolean(tab.externalPath);
      const previous = writesRef.current.get(path);
      const savedWorkspace = currentWorkspaceRef.current;
      let ok = false;
      const write = async () => {
        if (!isExternal && currentWorkspaceRef.current !== savedWorkspace) return;
        if (isExternal) {
          await bridge.writeExternalFile(path, tab.content);
          const st = await bridge.statExternalFile(path).catch(() => null);
          pendingExternalRef.current.delete(path);
          if (st?.exists) lastDiskMtimeRef.current.set(path, st.mtimeMs);
        } else {
          await bridge.writeMarkdownFile(path, tab.content);
          const st = await bridge.statFile(path).catch(() => null);
          if (currentWorkspaceRef.current !== savedWorkspace) return;
          pendingExternalRef.current.delete(path);
          if (st?.exists) lastDiskMtimeRef.current.set(path, st.mtimeMs);
        }
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? { ...t, savedContent: tab.content, dirty: t.content !== tab.content }
              : t
          )
        );
        ok = true;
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
        if (!silent) pushToast(`保存失败：${String(err)}`, { tone: "warning" });
      } finally {
        if (writesRef.current.get(path) === pending) writesRef.current.delete(path);
      }
      return ok;
    },
    [handleSaveAs, lastDiskMtimeRef, pendingExternalRef, pushToast, pushLog]
  );

  // Quiet background auto-save (2.5s debounce)
  useEffect(() => {
    if (!autoSaveEnabled || !activeTab || !activeTab.dirty || activeTab.isUntitled) return;
    const timer = window.setTimeout(() => {
      const latest = activeTabRef.current;
      if (
        latest?.dirty &&
        !latest.isUntitled &&
        !pendingExternalRef.current.has(latest.relPath) &&
        latest.id === activeTab.id &&
        latest.content === activeTab.content
      ) {
        void handleSave(true, latest);
      }
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [
    autoSaveEnabled,
    activeTab?.id,
    activeTab?.content,
    activeTab?.dirty,
    activeTab?.isUntitled,
    handleSave,
    pendingExternalRef,
  ]);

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
      if (tabsRef.current.some((t) => t.dirty)) {
        pushToast("当前存在未保存文档，请先保存后再切换工作区", { tone: "warning" });
        return;
      }
      const loaded = await loadWorkspacePath(nextRoot, false);
      if (loaded) {
        const rel = toWorkspaceRelative(nextRoot, tab.externalPath);
        if (rel) await openFile(rel);
      }
    },
    [loadWorkspacePath, openFile, pushToast]
  );

  const finalizeCloseTab = useCallback(
    (closing: OpenTab | undefined, id: string) => {
      if (closing) {
        closedTabsRef.current = [
          closing,
          ...closedTabsRef.current.filter((t) => t.id !== closing.id),
        ].slice(0, 15);
      }
      pendingExternalRef.current.delete(closing?.externalPath ?? closing?.relPath ?? id);
      disposePinnedPopoversForDoc(id);
      const nextTabs = tabsRef.current.filter((t) => t.id !== id);
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      if (activeTabIdRef.current === id) {
        const nextActiveId = nextTabs.length > 0 ? nextTabs[nextTabs.length - 1].id : null;
        activeTabIdRef.current = nextActiveId;
        setActiveTabId(nextActiveId);
      }
    },
    [pendingExternalRef]
  );

  const handleCloseTab = useCallback(
    (id: string) => {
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
            void handleSave(false, closing).then((ok) => {
              if (ok) finalizeCloseTab({ ...closing, dirty: false }, id);
            });
          },
          onDiscardAndContinue: () => {
            setCloseConfirm(null);
            finalizeCloseTab(closing, id);
          },
        });
        return;
      }

      finalizeCloseTab(closing, id);

      if (closing.dirty) {
        pushToast(`已关闭 ${closing.name}（未保存）`, {
          actionLabel: "恢复",
          tone: "warning",
          ms: 7000,
          onAction: () => {
            closedTabsRef.current = closedTabsRef.current.filter((t) => t.id !== closing.id);
            setTabs((prev) => (prev.some((t) => t.id === closing.id) ? prev : [...prev, closing]));
            setActiveTabId(closing.id);
          },
        });
      }
    },
    [finalizeCloseTab, handleSave, pushToast, setCloseConfirm]
  );

  const handleReopenClosedTab = useCallback(() => {
    const last = closedTabsRef.current.shift();
    if (!last) return;
    if (last.isUntitled || last.dirty) {
      setTabs((prev) => (prev.some((t) => t.id === last.id) ? prev : [...prev, last]));
      setActiveTabId(last.id);
    } else if (last.externalPath) {
      void openExternalFile(last.externalPath);
    } else {
      void openFile(last.relPath);
    }
  }, [openExternalFile, openFile]);

  const handleCycleTab = useCallback(
    (delta: number) => {
      const list = tabsRef.current;
      if (list.length < 2) return;
      const idx = list.findIndex((t) => t.id === activeTabIdRef.current);
      const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
      setActiveTabId(list[nextIdx].id);
      setSelection({ kind: "none" });
    },
    [setSelection]
  );

  const handleCloseOtherTabs = useCallback(
    (keepId: string) => {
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
        for (const t of closingTabs) {
          pendingExternalRef.current.delete(t.externalPath ?? t.relPath ?? t.id);
          disposePinnedPopoversForDoc(t.id);
        }
        const nextTabs = tabsRef.current.filter((t) => !closingIds.has(t.id));
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        activeTabIdRef.current = keepId;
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
              const savedIds = new Set<string>();
              for (const tab of untitledDirty) {
                const ok = await handleSave(false, tab);
                if (!ok) return;
                savedIds.add(tab.id);
              }
              const closing = others.map((t) =>
                savedIds.has(t.id) ? { ...t, dirty: false } : t
              );
              executeClose(closing, true);
            })();
          },
          onDiscardAndContinue: () => {
            setCloseConfirm(null);
            executeClose(others, true);
          },
        });
        return;
      }

      executeClose(others, true);
    },
    [handleSave, pendingExternalRef, pushToast, setCloseConfirm]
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
      setActiveTabId(id);
      setSelection({ kind: "none" });
    },
    [setSelection]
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
    handleCycleTab,
    handleMoveTab,
    handleSelectTab,
  };
}
