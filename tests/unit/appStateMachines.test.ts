// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloseConfirmState } from "@/layout/CloseConfirmModal";
import type {
  AbiSpec,
  EditorMode,
  F8HighlightEntry,
  InspectorSelection,
  OpenTab,
  TreeNode,
  WorkspaceDiscovery,
  WorkspaceFsEvent,
} from "@/types/emde";
import { readNumPref, readPref } from "@/app/appPrefs";
import { usePreferencesAndToasts } from "@/app/usePreferencesAndToasts";
import { useWorkspaceDocuments } from "@/app/useWorkspaceDocuments";
import { useWorkspaceSync } from "@/app/useWorkspaceSync";
import { bridge } from "@/services/bridge";
import {
  registerPinnedPopover,
  setActiveTabPopoverKey,
} from "@/utils/tabPopoverStore";

// React 19 act environment flag for jsdom tests
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mountHook<T>(useHookFn: () => T): {
  current: () => T;
  rerender: () => void;
  unmount: () => void;
} {
  let latest!: T;
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = createRoot(container);

  const Harness: React.FC = () => {
    latest = useHookFn();
    return null;
  };

  act(() => {
    root!.render(React.createElement(Harness));
  });

  return {
    current: () => latest,
    rerender: () => {
      act(() => {
        root!.render(React.createElement(Harness));
      });
    },
    unmount: () => {
      act(() => {
        root?.unmount();
      });
      root = null;
      container.remove();
    },
  };
}

describe("Core app & layout state machines", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.spyOn(bridge, "setWindowTheme").mockResolvedValue(undefined);
    vi.spyOn(bridge, "getCodeEngineStatus").mockResolvedValue({
      available: false,
      running: false,
      binaryPath: null,
      mode: "static-fallback",
      message: "static",
    });
    vi.spyOn(bridge, "loadF8Highlights").mockResolvedValue([]);
    vi.spyOn(bridge, "saveF8Highlights").mockResolvedValue(undefined);
    vi.spyOn(bridge, "recordDocSnapshot").mockResolvedValue(null);
    vi.spyOn(bridge, "listWorkspaceTree").mockResolvedValue([]);
    vi.spyOn(bridge, "onOpenTargets").mockResolvedValue(() => {});
    vi.spyOn(bridge, "takePendingLaunchTargets").mockResolvedValue([]);
    vi.spyOn(bridge, "ensureCodeProject").mockResolvedValue({
      sourceKind: "auto_directory",
      ideProjectPath: null,
      compileCommandsPath: null,
      compatHeaderPath: null,
      targetTriple: "arm-none-eabi",
      defines: [],
      includeDirs: [],
      systemIncludeDirs: [],
      fileCount: 0,
      regenerated: false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces width/font preference boundaries and Focus Write non-persistent sidebar collapse", () => {
    localStorage.setItem("emde:leftWidth", "999");
    localStorage.setItem("emde:rightWidth", "100");
    localStorage.setItem("emde:fontSize", "48");
    localStorage.setItem("emde:theme", "neon");
    expect(readNumPref("emde:leftWidth", 248, 200, 380)).toBe(248);
    expect(readNumPref("emde:rightWidth", 460, 340, 720)).toBe(460);
    localStorage.setItem("emde:rightWidth", "720");
    expect(readNumPref("emde:rightWidth", 460, 340, 720)).toBe(720);
    localStorage.setItem("emde:rightWidth", "100");
    expect(readNumPref("emde:fontSize", 16, 12, 24)).toBe(16);
    expect(readPref("emde:theme", "light", ["light", "dark", "sepia"])).toBe("light");

    localStorage.setItem("emde:sidebarOpen", "true");
    const hook = mountHook(() => usePreferencesAndToasts());
    expect(hook.current().sidebarOpen).toBe(true);
    expect(hook.current().leftWidth).toBe(248);
    expect(hook.current().rightWidth).toBe(460);

    // Entering Focus Write collapses sidebars WITHOUT persisting `sidebarOpen=false`
    act(() => {
      hook.current().handleChangeViewMode("write");
    });
    expect(hook.current().viewMode).toBe("write");
    expect(hook.current().sidebarOpen).toBe(false);
    expect(localStorage.getItem("emde:sidebarOpen")).toBe("true");

    // Exiting Focus Write restores previous sidebar state cleanly
    act(() => {
      hook.current().handleChangeViewMode("read");
    });
    expect(hook.current().sidebarOpen).toBe(true);

    // Entering Proofread opens right workbench and restores closed state on return to Read
    act(() => {
      hook.current().handleChangeViewMode("proofread");
    });
    expect(hook.current().rightSidebarOpen).toBe(true);
    act(() => {
      hook.current().handleChangeViewMode("read");
    });
    expect(hook.current().rightSidebarOpen).toBe(false);

    hook.unmount();
  });

  it("handles untitled Save-As overwrite, external file primary keys, and pinned popover disposal", async () => {
    const disposedPopovers: string[] = [];
    vi.spyOn(bridge, "readExternalFile").mockResolvedValue("# External A");
    vi.spyOn(bridge, "statExternalFile").mockResolvedValue({ exists: true, mtimeMs: 1000, size: 12 });
    vi.spyOn(bridge, "writeExternalFile").mockImplementation(async (p) => p);
    vi.spyOn(bridge, "saveFileDialog").mockResolvedValue("D:/notes/ext.md");

    let latestCloseConfirm: CloseConfirmState | null = null;
    const setCloseConfirm: React.Dispatch<React.SetStateAction<CloseConfirmState | null>> = (v) => {
      latestCloseConfirm = typeof v === "function" ? v(latestCloseConfirm) : v;
    };

    const hook = mountHook(() => {
      const [markdownMode, setEditorMode] = React.useState<EditorMode>("wysiwyg");
      const [, setSelection] = React.useState<InspectorSelection>({ kind: "none" });
      const docScrollRef = React.useRef<HTMLDivElement | null>(null);
      const editorHandleRef = React.useRef(null);
      const pendingExternalRef = React.useRef(new Map<string, string>());
      const lastDiskMtimeRef = React.useRef(new Map<string, number>());
      const onWorkspaceResetRef = React.useRef(() => {});
      return useWorkspaceDocuments({
        autoSaveEnabled: false,
        markdownMode,
        setEditorMode,
        sourceScroller: null,
        docScrollRef,
        editorHandleRef,
        pendingExternalRef,
        lastDiskMtimeRef,
        onWorkspaceResetRef,
        setSelection,
        setCloseConfirm,
        collapseSidebarWithoutPersist: () => {},
        revealWindowOnce: () => {},
        pushLog: () => {},
        pushToast: () => {},
      });
    });

    // 1. Open external file -> authoritative primary key is `ext:D:/notes/ext.md`
    await act(async () => {
      await hook.current().openAbsFile("D:\\notes\\ext.md");
    });
    expect(hook.current().tabs).toHaveLength(1);
    expect(hook.current().tabs[0].id).toBe("ext:D:/notes/ext.md");
    expect(hook.current().tabs[0].relPath).toBe("D:/notes/ext.md");

    // Pin a popover on the existing external tab so we verify overwrite disposes it
    setActiveTabPopoverKey("ext:D:/notes/ext.md::wysiwyg");
    const elOld = document.createElement("div");
    registerPinnedPopover(
      "ext:D:/notes/ext.md",
      "ext:D:/notes/ext.md::wysiwyg",
      elOld,
      () => disposedPopovers.push("old-ext")
    );

    // 2. Create untitled tab, edit it, pin a popover on it, then Save-As OVER `D:/notes/ext.md`
    act(() => {
      hook.current().handleNewUntitledTab();
    });
    const untitledId = hook.current().activeTabId!;
    expect(untitledId).toMatch(/^untitled:/);
    setActiveTabPopoverKey(`${untitledId}::wysiwyg`);
    const elUntitled = document.createElement("div");
    registerPinnedPopover(
      untitledId,
      `${untitledId}::wysiwyg`,
      elUntitled,
      () => disposedPopovers.push("untitled")
    );

    act(() => {
      hook.current().handleDocChange("# Overwritten Content");
    });
    expect(hook.current().activeTab?.dirty).toBe(true);

    await act(async () => {
      await hook.current().handleSaveAs();
    });

    // Old overwritten tab deduplicated + its pinned popover disposed; untitled tab renamed to target id
    expect(hook.current().tabs).toHaveLength(1);
    expect(hook.current().tabs[0].id).toBe("ext:D:/notes/ext.md");
    expect(hook.current().tabs[0].content).toBe("# Overwritten Content");
    expect(hook.current().tabs[0].dirty).toBe(false);
    expect(disposedPopovers).toEqual(["old-ext"]);

    // 3. Create another dirty untitled tab and trigger Save-and-Close via CloseConfirmModal callback
    act(() => {
      hook.current().handleNewUntitledTab();
    });
    const secondUntitled = hook.current().activeTabId!;
    act(() => {
      hook.current().handleDocChange("draft text");
    });
    vi.spyOn(bridge, "saveFileDialog").mockResolvedValue("D:/notes/saved_draft.md");
    act(() => {
      hook.current().handleCloseTab(secondUntitled);
    });
    expect(latestCloseConfirm).not.toBeNull();
    await act(async () => {
      latestCloseConfirm!.onSaveAndContinue();
      await new Promise((r) => setTimeout(r, 20));
    });
    // Tab closed cleanly AFTER saving to disk (not left open!)
    expect(hook.current().tabs.some((t) => t.id === secondUntitled)).toBe(false);
    expect(hook.current().tabs.some((t) => t.id === "ext:D:/notes/saved_draft.md")).toBe(false);

    hook.unmount();
  });

  it("handles background tab external watcher updates (clean hot-reload vs dirty hunk queue) and F8 isolation", async () => {
    let fsListener: ((ev: WorkspaceFsEvent) => void) | null = null;
    vi.spyOn(bridge, "onWorkspaceFsChange").mockImplementation(async (cb) => {
      fsListener = cb;
      return () => {
        fsListener = null;
      };
    });
    const readFileSpy = vi.spyOn(bridge, "readMarkdownFile").mockImplementation(async (rel) => {
      if (rel === "docs/bg_clean.md") return "# Disk Fresh Clean";
      if (rel === "docs/bg_dirty.md") return "# Disk Fresh Dirty";
      return "";
    });
    vi.spyOn(bridge, "statFile").mockResolvedValue({ exists: true, mtimeMs: 2000, size: 18 });
    const saveF8Spy = vi.spyOn(bridge, "saveF8Highlights").mockResolvedValue(undefined);
    const toasts: string[] = [];

    const initialTabs: OpenTab[] = [
      {
        id: "docs/active.md",
        relPath: "docs/active.md",
        name: "active.md",
        content: "# Active",
        savedContent: "# Active",
        dirty: false,
      },
      {
        id: "docs/bg_clean.md",
        relPath: "docs/bg_clean.md",
        name: "bg_clean.md",
        content: "# Old Clean",
        savedContent: "# Old Clean",
        dirty: false,
      },
      {
        id: "docs/bg_dirty.md",
        relPath: "docs/bg_dirty.md",
        name: "bg_dirty.md",
        content: "# Local Dirty",
        savedContent: "# Old Dirty",
        dirty: true,
      },
    ];

    const workspace: WorkspaceDiscovery = {
      workspaceRoot: "/ws",
      hasConfig: true,
      config: { schemaVersion: "1" },
    };

    let tabsState = initialTabs;
    const pendingExternal = new Map<string, string>();
    const lastDiskMtime = new Map<string, number>();

    const hook = mountHook(() => {
      const [tabs, setTabs] = React.useState<OpenTab[]>(initialTabs);
      const [activeTabId, setActiveTabId] = React.useState<string | null>("docs/active.md");
      const [, setTree] = React.useState<TreeNode[]>([]);
      const [, setActiveAbi] = React.useState<AbiSpec>({
        pointerBits: 32,
        endian: "little",
        pack: null,
      });
      tabsState = tabs;
      const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
      const tabsRef = React.useRef(tabs);
      const activeTabRef = React.useRef(activeTab);
      const wsRef = React.useRef<WorkspaceDiscovery | null>(workspace);
      const writesRef = React.useRef(new Map<string, Promise<void>>());
      const pendingExternalRef = React.useRef(pendingExternal);
      const lastDiskMtimeRef = React.useRef(lastDiskMtime);
      const editorHandleRef = React.useRef(null);
      const sourceHandleRef = React.useRef(null);
      tabsRef.current = tabs;
      activeTabRef.current = activeTab;

      const sync = useWorkspaceSync({
        workspace,
        root: "/ws",
        activeTab,
        activeTabId,
        isSourceFile: false,
        editorMode: "wysiwyg",
        viewMode: "read",
        paletteOpen: false,
        engineStatus: null,
        tabsRef,
        activeTabRef,
        currentWorkspaceRef: wsRef,
        writesRef,
        pendingExternalRef,
        lastDiskMtimeRef,
        editorHandleRef,
        sourceHandleRef,
        setTree,
        setTabs,
        setActiveTabId,
        setActiveAbi,
        handleDocChange: () => {},
        refreshEngineStatus: async () => {},
        resetLastLoggedEngineKey: () => {},
        pushLog: () => {},
        pushToast: (msg) => toasts.push(msg),
      });

      return { sync, tabs, activeTabId, setActiveTabId };
    });

    // Wait for watcher subscription effect
    await act(async () => {
      await Promise.resolve();
    });
    expect(fsListener).not.toBeNull();

    // Emit external fs-change touching BOTH background tabs (one clean, one dirty)
    await act(async () => {
      fsListener!({
        docPaths: ["docs/bg_clean.md", "docs/bg_dirty.md"],
        sourcePaths: [],
        configChanged: false,
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(readFileSpy).toHaveBeenCalledWith("docs/bg_clean.md");
    expect(readFileSpy).toHaveBeenCalledWith("docs/bg_dirty.md");
    // Clean background tab silently hot-reloaded
    expect(tabsState.find((t) => t.id === "docs/bg_clean.md")?.content).toBe("# Disk Fresh Clean");
    expect(tabsState.find((t) => t.id === "docs/bg_clean.md")?.dirty).toBe(false);
    // Dirty background tab preserved local content and queued external disk content for Hunk review
    expect(tabsState.find((t) => t.id === "docs/bg_dirty.md")?.content).toBe("# Local Dirty");
    expect(pendingExternal.get("docs/bg_dirty.md")).toBe("# Disk Fresh Dirty");
    expect(toasts.some((m) => m.includes("bg_dirty.md"))).toBe(true);

    // F8 highlight cycles color and persists keyed by authoritative `tab.id`
    act(() => {
      hook.current().sync.handleToggleF8Term("UART_CR1", false);
    });
    expect(hook.current().sync.f8Highlights).toEqual<F8HighlightEntry[]>([
      { term: "UART_CR1", colorIndex: 0 },
    ]);
    expect(saveF8Spy).toHaveBeenLastCalledWith("docs/active.md", [
      { term: "UART_CR1", colorIndex: 0 },
    ]);

    act(() => {
      hook.current().sync.handleToggleF8Term("UART_CR1", false);
    });
    expect(hook.current().sync.f8Highlights).toEqual<F8HighlightEntry[]>([
      { term: "UART_CR1", colorIndex: 1 },
    ]);

    act(() => {
      hook.current().sync.handleClearAllF8();
    });
    expect(hook.current().sync.f8Highlights).toEqual([]);
    expect(saveF8Spy).toHaveBeenLastCalledWith("docs/active.md", []);

    hook.unmount();
  });

  it("isolates handleDocChange by sourceDocKey and auto-saves dirty tabs on close when autoSave is enabled", async () => {
    vi.spyOn(bridge, "readExternalFile").mockImplementation(async (p) =>
      p.endsWith("a.md") ? "# A" : "# B"
    );
    vi.spyOn(bridge, "statExternalFile").mockResolvedValue({ exists: true, mtimeMs: 1000, size: 3 });
    const writeSpy = vi.spyOn(bridge, "writeExternalFile").mockImplementation(async (p) => p);

    const hook = mountHook(() => {
      const [markdownMode, setEditorMode] = React.useState<EditorMode>("wysiwyg");
      const [, setSelection] = React.useState<InspectorSelection>({ kind: "none" });
      const [, setCloseConfirm] = React.useState<CloseConfirmState | null>(null);
      const docScrollRef = React.useRef<HTMLDivElement | null>(null);
      const editorHandleRef = React.useRef(null);
      const pendingExternalRef = React.useRef(new Map<string, string>());
      const lastDiskMtimeRef = React.useRef(new Map<string, number>());
      const onWorkspaceResetRef = React.useRef(() => {});
      return useWorkspaceDocuments({
        autoSaveEnabled: true,
        markdownMode,
        setEditorMode,
        sourceScroller: null,
        docScrollRef,
        editorHandleRef,
        pendingExternalRef,
        lastDiskMtimeRef,
        onWorkspaceResetRef,
        setSelection,
        setCloseConfirm,
        collapseSidebarWithoutPersist: () => {},
        revealWindowOnce: () => {},
        pushLog: () => {},
        pushToast: () => {},
      });
    });

    await act(async () => {
      await hook.current().openAbsFile("D:/notes/a.md");
      await hook.current().openAbsFile("D:/notes/b.md");
    });
    expect(hook.current().activeTabId).toBe("ext:D:/notes/b.md");

    // Late debounced flush from Tab A after switching to Tab B MUST update Tab A, NEVER Tab B!
    act(() => {
      hook.current().handleDocChange("# A Edited", "D:/notes/a.md");
    });
    expect(hook.current().tabs.find((t) => t.id === "ext:D:/notes/a.md")?.content).toBe("# A Edited");
    expect(hook.current().tabs.find((t) => t.id === "ext:D:/notes/a.md")?.dirty).toBe(true);
    expect(hook.current().tabs.find((t) => t.id === "ext:D:/notes/b.md")?.content).toBe("# B");
    expect(hook.current().tabs.find((t) => t.id === "ext:D:/notes/b.md")?.dirty).toBe(false);

    // Closing dirty Tab A with autoSaveEnabled=true persists to disk before closing
    await act(async () => {
      hook.current().handleCloseTab("ext:D:/notes/a.md");
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(writeSpy).toHaveBeenCalledWith("D:/notes/a.md", "# A Edited");
    expect(hook.current().tabs.some((t) => t.id === "ext:D:/notes/a.md")).toBe(false);
    expect(hook.current().canReopenClosedTab).toBe(true);

    hook.unmount();
  });
});
