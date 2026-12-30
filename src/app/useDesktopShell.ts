import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { preparePrintSemantics, preparePrintSources } from "@/codeblock/CodeBlockNodeView";
import {
  preparePrintThemeImages,
  setThemeImagesPrintMode,
} from "@/utils/themeImageVariants";
import { ensureCtrlHoverGlobalTracking, hideCtrlHoverPeek } from "@/codeblock/ctrlHoverPeek";
import type { ProseMirrorEditorHandle } from "@/editor/ProseMirrorEditor";
import type { SourceEditorHandle } from "@/editor/SourceEditor";
import type { CloseConfirmState } from "@/layout/CloseConfirmModal";
import type { HunkReviewMode } from "@/layout/HunkReviewModal";
import type { LightboxImage } from "@/layout/ImageLightbox";
import { bridge } from "@/services/bridge";
import { clearRecoveryDrafts } from "@/services/draftRecovery";
import { markdownPath } from "@/services/fileLanguage";
import type {
  ContextMenuState,
  EditorMode,
  LaunchTarget,
  OpenTab,
  TreeNode,
  ViewMode,
  WorkspaceDiscovery,
} from "@/types/emde";
import { buildTextEditCore } from "@/utils/contextMenuBuilder";
import { readClipboardSafe, writeClipboardSafe } from "@/utils/copyFeedback";
import { inputCaretController } from "@/utils/inputCaretController";
import { setActiveTabPopoverKey } from "@/utils/tabPopoverStore";
import { consumeWheelZoomDelta, createWheelZoomAccumulator } from "@/utils/wheelZoom";
import { FONT_SIZE_DEFAULT, FONT_SIZE_MAX, FONT_SIZE_MIN } from "./appPrefs";
import type { PushLogFn, PushToastFn } from "./usePreferencesAndToasts";

export interface UseDesktopShellOptions {
  workspace: WorkspaceDiscovery | null;
  activeTab: OpenTab | null;
  activeTabId: string | null;
  isSourceFile: boolean;
  editorMode: EditorMode;
  viewMode: ViewMode;
  autoSaveEnabled: boolean;
  paletteOpen: boolean;
  hunkReview: HunkReviewMode;
  lightboxImage: LightboxImage | null;
  annotationStudio?: unknown;
  desktopModalOpen: boolean;
  closeConfirm: CloseConfirmState | null;
  contextMenu: ContextMenuState | null;
  tabsRef: React.MutableRefObject<OpenTab[]>;
  activeTabRef: React.MutableRefObject<OpenTab | null>;
  activeTabIdRef: React.MutableRefObject<string | null>;
  writesRef: React.MutableRefObject<Map<string, Promise<void>>>;
  pendingExternalRef?: React.MutableRefObject<Map<string, string>>;
  editorHandleRef: React.MutableRefObject<ProseMirrorEditorHandle | null>;
  sourceHandleRef: React.MutableRefObject<SourceEditorHandle | null>;
  handleLaunchTargetsRef: React.MutableRefObject<
    (targets: LaunchTarget[], isInitialLaunch: boolean) => Promise<void>
  >;
  revealWindowOnce: () => void;
  setContextMenu: React.Dispatch<React.SetStateAction<ContextMenuState | null>>;
  setPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setFindOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setFindShowReplace: React.Dispatch<React.SetStateAction<boolean>>;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setRightSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setFontSize: React.Dispatch<React.SetStateAction<number>>;
  setCloseConfirm: React.Dispatch<React.SetStateAction<CloseConfirmState | null>>;
  setTree: React.Dispatch<React.SetStateAction<TreeNode[]>>;
  handleDocChange: (nextContent: string) => void;
  handleSave: (silent?: boolean, explicitTab?: OpenTab) => Promise<OpenTab | null>;
  handleSaveAs: (explicitTab?: OpenTab) => Promise<OpenTab | null>;
  handleNewUntitledTab: () => void;
  handleOpenFileDialog: () => Promise<void>;
  handleOpenWorkspaceDialog: () => Promise<void>;
  handleCloseTab: (id: string) => void;
  handleReopenClosedTab: () => void;
  handleCycleTab: (delta: number) => void;
  handleToggleEditorMode: () => void;
  handleChangeViewMode: (nextMode: ViewMode) => void;
  pushLog: PushLogFn;
  pushToast: PushToastFn;
}

export function useDesktopShell(opts: UseDesktopShellOptions) {
  const {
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
  } = opts;

  const [isDragOver, setIsDragOver] = useState(false);
  const allowWindowCloseRef = useRef(false);

  const handleToggleFullscreen = useCallback(() => {
    void bridge.toggleWindowFullscreen();
  }, []);

  const handlePrint = useCallback(async () => {
    const tab = activeTabRef.current;
    if (!tab) return;
    await Promise.all([
      preparePrintSemantics(),
      preparePrintThemeImages(),
      sourceHandleRef.current?.preparePrint(),
    ]);
    if (activeTabRef.current?.id !== tab.id) return;
    pushLog("export", "打印 / PDF");
    preparePrintSources(true);
    setThemeImagesPrintMode(true);
    sourceHandleRef.current?.setPrint(true);
    requestAnimationFrame(() => {
      window.print();
    });
  }, [activeTabRef, pushLog, sourceHandleRef]);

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

  // Print mode materialization
  useEffect(() => {
    const media = window.matchMedia("print");
    const before = () => {
      preparePrintSources(true);
      setThemeImagesPrintMode(true);
      sourceHandleRef.current?.setPrint(true);
    };
    const after = () => {
      preparePrintSources(false);
      setThemeImagesPrintMode(false);
      sourceHandleRef.current?.setPrint(false);
    };
    const change = () => (media.matches ? before() : after());
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    media.addEventListener("change", change);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
      media.removeEventListener("change", change);
    };
  }, [sourceHandleRef]);

  // Mount global smooth tri-state input caret engine (EN Blue / ZH Red / CAPS Green + Insert Block)
  useEffect(() => {
    return inputCaretController.mount();
  }, []);

  // Global native-menu eliminator: NEVER let Chromium/WebView2 dark default context menu leak anywhere!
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
  }, [setContextMenu]);

  // Global Ctrl/Meta held state & pointer coordinates tracking
  useEffect(() => {
    ensureCtrlHoverGlobalTracking();
  }, []);

  // Immediately clear smooth caret overlay and isolate per-tab pinned popovers on tab / mode switch
  useEffect(() => {
    inputCaretController.hide();
    setActiveTabPopoverKey(activeTabId && viewMode !== "write" ? `${activeTabId}::${editorMode}` : "");
  }, [activeTabId, editorMode, viewMode]);

  // Unsaved protection on browser reload
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (allowWindowCloseRef.current) return;
      const hasUnsaved = tabsRef.current.some(
        (t) => t.dirty && (!autoSaveEnabled || t.isUntitled)
      );
      if (hasUnsaved) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [autoSaveEnabled, tabsRef]);

  // Native Tauri window close guard: flush auto-saves cleanly, prompt on remaining dirty/untitled tabs
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void bridge
      .onWindowCloseRequested(async (event, win) => {
        if (allowWindowCloseRef.current) return;
        editorHandleRef.current?.flushPendingChanges();
        sourceHandleRef.current?.flushPendingChanges();
        const curTabs = tabsRef.current;
        const hasConflict = (t: OpenTab) =>
          Boolean(pendingExternalRef?.current.has(t.externalPath ?? t.relPath));
        const savableDirty = autoSaveEnabled
          ? curTabs.filter((t) => t.dirty && !t.isUntitled && !hasConflict(t))
          : [];
        const needPrompt = curTabs.filter(
          (t) => t.dirty && (t.isUntitled || !autoSaveEnabled || hasConflict(t))
        );
        if (savableDirty.length === 0 && needPrompt.length === 0 && writesRef.current.size === 0) {
          clearRecoveryDrafts();
          return;
        }
        event.preventDefault();
        for (const t of savableDirty) {
          await handleSave(true, t);
        }
        if (writesRef.current.size > 0) {
          await Promise.allSettled(writesRef.current.values());
        }
        const remainingDirty = tabsRef.current.filter((t) => t.dirty);
        if (remainingDirty.length === 0) {
          clearRecoveryDrafts();
          allowWindowCloseRef.current = true;
          await win.close();
          return;
        }
        setCloseConfirm({
          title: "退出前保存未保存的更改？",
          description: `以下 ${remainingDirty.length} 份文档有未保存的内容：`,
          files: remainingDirty.map((t) => t.name),
          onSaveAndContinue: () => {
            setCloseConfirm(null);
            void (async () => {
              for (const t of remainingDirty) {
                const ok = await handleSave(false, t);
                if (!ok) return;
              }
              clearRecoveryDrafts();
              allowWindowCloseRef.current = true;
              await win.close();
            })();
          },
          onDiscardAndContinue: () => {
            setCloseConfirm(null);
            clearRecoveryDrafts();
            allowWindowCloseRef.current = true;
            void win.close();
          },
        });
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [autoSaveEnabled, editorHandleRef, handleSave, pendingExternalRef, setCloseConfirm, tabsRef, writesRef]);

  // Native OS file / folder / image drag-and-drop directly onto EMDE window
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const imgExtRe = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

    void bridge
      .onWindowDragDrop((payload) => {
        if (disposed) return;
        if (payload.type === "enter" || payload.type === "over") {
          setIsDragOver(true);
        } else if (payload.type === "leave") {
          setIsDragOver(false);
        } else if (payload.type === "drop") {
          setIsDragOver(false);
          const paths = payload.paths ?? [];
          if (paths.length === 0) return;

          const curTab = activeTabRef.current;
          const allImages = paths.every((p) => imgExtRe.test(p));
          if (allImages && curTab && (curTab.isUntitled || markdownPath.test(curTab.relPath))) {
            if (curTab.isUntitled) {
              pushToast("请先保存当前未命名文档，再拖入本地图片", { tone: "warning" });
              return;
            }
            void (async () => {
              for (const imgPath of paths) {
                try {
                  const saved = await bridge.importDroppedImage(
                    imgPath,
                    curTab.externalPath ?? curTab.relPath,
                    Boolean(curTab.externalPath)
                  );
                  const alt = saved.fileName.replace(/\.[^.]+$/, "");
                  if (editorMode === "wysiwyg" && editorHandleRef.current) {
                    editorHandleRef.current.insertImage(saved.markdownPath, alt);
                  } else {
                    const mdSnippet = `\n![${alt}](${saved.markdownPath})\n`;
                    handleDocChange((activeTabRef.current?.content ?? "") + mdSnippet);
                  }
                  if (!curTab.externalPath) {
                    void bridge.listWorkspaceTree().then(setTree).catch(() => {});
                  }
                  pushToast(`已插入图片 ${saved.fileName}`, { tone: "success", ms: 2000 });
                } catch (err) {
                  pushToast(`插入图片失败：${String(err)}`, { tone: "warning" });
                }
              }
            })();
            return;
          }

          void (async () => {
            const inspected = await Promise.all(paths.map((p) => bridge.inspectLaunchPath(p)));
            const valid = inspected.filter((x): x is LaunchTarget => x !== null);
            if (valid.length > 0) {
              await handleLaunchTargetsRef.current(valid, false);
            }
          })();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [activeTabRef, editorHandleRef, editorMode, handleDocChange, handleLaunchTargetsRef, pushToast, setTree]);

  // Dynamic native window title (visible in Windows taskbar & Alt+Tab)
  useEffect(() => {
    const wsShort = workspace?.workspaceRoot.split("/").pop();
    const title = activeTab
      ? `${activeTab.dirty ? "● " : ""}${activeTab.name}${
          wsShort && !activeTab.externalPath && !activeTab.isUntitled ? ` — ${wsShort}` : ""
        } — EMDE`
      : wsShort
      ? `${wsShort} — EMDE`
      : "EMDE — 嵌入式 Markdown 编辑器";
    void bridge.setWindowTitle(title);
  }, [
    activeTab?.name,
    activeTab?.dirty,
    activeTab?.externalPath,
    activeTab?.isUntitled,
    workspace?.workspaceRoot,
  ]);

  // Global keyboard shortcuts (guarded against blocking modals / menus)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F11") {
        e.preventDefault();
        handleToggleFullscreen();
        return;
      }
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      const hasBlockingModal = Boolean(
        hunkReview || lightboxImage || annotationStudio || desktopModalOpen || closeConfirm || contextMenu
      );
      if (key === "k" && !e.shiftKey && !e.altKey && !hasBlockingModal) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (hasBlockingModal || paletteOpen) return;
      if (e.key === "Tab") {
        e.preventDefault();
        handleCycleTab(e.shiftKey ? -1 : 1);
        return;
      }
      if (key === "n" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        handleNewUntitledTab();
      } else if (key === "o" && e.shiftKey) {
        e.preventDefault();
        void handleOpenWorkspaceDialog();
      } else if (key === "o" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleOpenFileDialog();
      } else if (key === "w" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        if (activeTabIdRef.current) {
          handleCloseTab(activeTabIdRef.current);
        }
      } else if (key === "t" && e.shiftKey) {
        e.preventDefault();
        handleReopenClosedTab();
      } else if (key === "p") {
        e.preventDefault();
        void handlePrint();
      } else if (key === "f") {
        e.preventDefault();
        setFindOpen(true);
        setFindShowReplace(false);
      } else if (key === "h") {
        e.preventDefault();
        setFindOpen(true);
        setFindShowReplace(true);
      } else if (key === "s" && e.shiftKey) {
        e.preventDefault();
        void handleSaveAs();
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
      } else if ((e.key === "=" || e.key === "+") && !e.altKey) {
        e.preventDefault();
        setFontSize((s) => Math.min(FONT_SIZE_MAX, s + 1));
      } else if (e.key === "-" && !e.altKey) {
        e.preventDefault();
        setFontSize((s) => Math.max(FONT_SIZE_MIN, s - 1));
      } else if (e.key === "0" && !e.altKey) {
        e.preventDefault();
        setFontSize(FONT_SIZE_DEFAULT);
      } else if (
        !e.defaultPrevented &&
        !e.isComposing &&
        !e.altKey &&
        (key === "z" || (key === "y" && !e.shiftKey))
      ) {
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
    activeTabIdRef,
    editorHandleRef,
    sourceHandleRef,
    handleSave,
    handleSaveAs,
    handlePrint,
    handleNewUntitledTab,
    handleOpenFileDialog,
    handleOpenWorkspaceDialog,
    handleCloseTab,
    handleReopenClosedTab,
    handleCycleTab,
    handleToggleFullscreen,
    handleToggleEditorMode,
    handleChangeViewMode,
    setFindOpen,
    setFindShowReplace,
    setFontSize,
    setPaletteOpen,
    setRightSidebarOpen,
    setSidebarOpen,
    viewMode,
    editorMode,
    isSourceFile,
    paletteOpen,
    hunkReview,
    lightboxImage,
    annotationStudio,
    desktopModalOpen,
    closeConfirm,
    contextMenu,
  ]);

  // Global Ctrl/Meta + Mouse Wheel (and Precision Trackpad Pinch) document font zoom.
  // Capture-phase passive:false listener prevents WebView2 native page zoom while yielding to ImageLightbox.
  const wheelZoomAccRef = useRef(createWheelZoomAccumulator());
  useEffect(() => {
    const onWheelZoom = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (lightboxImage) return;
      e.preventDefault();
      if (hunkReview || desktopModalOpen || closeConfirm || paletteOpen || contextMenu) {
        return;
      }
      const step = consumeWheelZoomDelta(
        wheelZoomAccRef.current,
        e.deltaY,
        e.deltaMode,
        e.timeStamp || performance.now()
      );
      if (step === 0) return;
      hideCtrlHoverPeek();
      inputCaretController.hide();
      setFontSize((s) => Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, s + step)));
    };
    window.addEventListener("wheel", onWheelZoom, { passive: false, capture: true });
    return () => window.removeEventListener("wheel", onWheelZoom, true);
  }, [
    lightboxImage,
    hunkReview,
    desktopModalOpen,
    closeConfirm,
    paletteOpen,
    contextMenu,
    setFontSize,
  ]);

  return {
    isDragOver,
    handleToggleFullscreen,
    handlePrint,
  };
}
