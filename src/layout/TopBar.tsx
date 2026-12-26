import { markdownPath } from "@/services/fileLanguage";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Code2,
  Command,
  Eye,
  FileCode2,
  FilePlus2,
  FileText,
  FolderOpen,
  History,
  Minus,
  MonitorCog,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Plus,
  Printer,
  RotateCcw,
  Save,
  SaveAll,
  Search,
  X,
} from "lucide-react";
import type {
  ContextMenuEntry,
  EditorMode,
  OpenTab,
  ReadingWidth,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { bridge, type DesktopWindowHandle } from "@/services/bridge";
import { modKey } from "@/utils/platform";
import { buildTabContextMenu } from "@/utils/contextMenuBuilder";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import { registerBlockingOverlay } from "@/utils/overlayBus";
import { FONT_SIZE_MAX, FONT_SIZE_MIN } from "@/app/appPrefs";

export type TopBarTab = Pick<
  OpenTab,
  "id" | "relPath" | "name" | "dirty" | "externalPath" | "isUntitled"
>;

interface TopBarProps {
  workspaceName: string;
  workspaceRoot?: string | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  rightSidebarOpen: boolean;
  onToggleRightSidebar: () => void;
  onOpenWorkspace: () => void;
  onOpenFileDialog: () => void;
  onNewUntitledTab: () => void;
  onSaveAsDocument: () => void;
  onRevealTabInExplorer?: (tab: TopBarTab) => void;
  onSwitchTabToFolder?: (tab: TopBarTab) => void;
  onOpenDesktopIntegration: () => void;
  tabs: TopBarTab[];
  activeTabId: string | null;
  onMoveTab: (id: string, to: number) => void;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseOtherTabs?: (id: string) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuEntry[]) => void;
  viewMode: ViewMode;
  onChangeViewMode: (mode: ViewMode) => void;
  editorMode: EditorMode;
  onToggleEditorMode?: () => void;
  onOpenCommandPalette: () => void;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  readingWidth: ReadingWidth;
  onChangeReadingWidth: (width: ReadingWidth) => void;
  fontSize: number;
  onAdjustFontSize: (delta: number) => void;
  onResetFontSize: () => void;
  onSaveDocument: () => void;
  onPrintDocument: () => void;
  onExportInteractiveHtml?: () => void;
  onOpenFind: () => void;
  onOpenHistory: () => void;
  autoSaveEnabled?: boolean;
  onToggleAutoSave?: () => void;
  canReopenClosedTab?: boolean;
  onReopenClosedTab?: () => void;
}

function useNativeWindow(): DesktopWindowHandle | null {
  const [win, setWin] = useState<DesktopWindowHandle | null>(null);
  useEffect(() => {
    let active = true;
    void bridge.getNativeWindow().then((resolved) => {
      if (active) setWin(resolved);
    });
    return () => {
      active = false;
    };
  }, []);
  return win;
}

export const TopBar: React.FC<TopBarProps> = React.memo(
  ({
    workspaceName,
    workspaceRoot,
    sidebarOpen,
    onToggleSidebar,
    rightSidebarOpen,
    onToggleRightSidebar,
    onOpenWorkspace,
    onOpenFileDialog,
    onNewUntitledTab,
    onSaveAsDocument,
    onRevealTabInExplorer,
    onSwitchTabToFolder,
    onOpenDesktopIntegration,
    tabs,
    activeTabId,
    onMoveTab,
    onSelectTab,
    onCloseTab,
    onCloseOtherTabs,
    onOpenContextMenu,
    viewMode,
    onChangeViewMode,
    editorMode,
    onToggleEditorMode,
    onOpenCommandPalette,
    theme,
    onChangeTheme,
    readingWidth,
    onChangeReadingWidth,
    fontSize,
    onAdjustFontSize,
    onResetFontSize,
    onSaveDocument,
    onPrintDocument,
    onExportInteractiveHtml,
    onOpenFind,
    onOpenHistory,
    autoSaveEnabled,
    onToggleAutoSave,
    canReopenClosedTab,
    onReopenClosedTab,
  }) => {
    const [moreOpen, setMoreOpen] = useState(false);
    const [isMaximized, setIsMaximized] = useState(false);
    const nativeWin = useNativeWindow();
    const isDesktopWindow = Boolean(nativeWin);
    const moreBtnRef = useRef<HTMLButtonElement | null>(null);
    const moreMenuRef = useRef<HTMLDivElement | null>(null);

    const cancelDrag = useRef<(() => void) | null>(null);
    const cancelTitlebarDragRef = useRef<(() => void) | null>(null);
    const syncMaximizedRef = useRef<() => void>(() => {});
    const dragged = useRef(false);
    useEffect(
      () => () => {
        cancelDrag.current?.();
        cancelTitlebarDragRef.current?.();
      },
      []
    );

    const beginTabDrag = (e: React.PointerEvent<HTMLDivElement>, id: string) => {
      if (e.button !== 0 || !e.isPrimary) return;
      dragged.current = false;
      if (tabs.length < 2 || (e.target as Element).closest("button")) return;
      const tab = e.currentTarget;
      const strip = tab.parentElement!;
      const items = Array.from(strip.querySelectorAll<HTMLElement>(".emde-tab"));
      const from = items.indexOf(tab);
      const bounds = strip.getBoundingClientRect();
      const rects = items.map(item => item.getBoundingClientRect());
      const startScroll = strip.scrollLeft;
      const startX = e.clientX;
      const pointerId = e.pointerId;
      const stride = rects[from].width + parseFloat(getComputedStyle(strip).columnGap);
      let x = startX;
      let to = from;
      let frame = 0;

      // Compare with the original slots so different title lengths never
      // oscillate as neighbours make room. Only commit on release.
      const paint = () => {
        frame = 0;
        const speed = x < bounds.left + 24 ? -10 : x > bounds.right - 24 ? 10 : 0;
        const before = strip.scrollLeft;
        if (speed) strip.scrollLeft += speed;
        const scroll = strip.scrollLeft - startScroll;
        const dx = x - startX + scroll;
        const cursor = x + scroll;
        to = 0;
        rects.forEach((r, i) => {
          if (i === from) return;
          const middle = r.left + r.width / 2;
          if (cursor > middle || (cursor === middle && i > from)) to++;
        });
        items.forEach((item, i) => {
          let shift = 0;
          if (i === from) {
            const min = rects[0].left - rects[i].left;
            const max = rects.at(-1)!.right - rects[i].right;
            shift = Math.max(min, Math.min(dx, max));
          } else if (i > from && i <= to) shift = -stride;
          else if (i < from && i >= to) shift = stride;
          item.style.transform = `translateX(${shift}px)`;
        });
        if (strip.scrollLeft !== before) frame = requestAnimationFrame(paint);
      };
      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        x = ev.clientX;
        if (!dragged.current) {
          if (Math.abs(x - startX) < 5) return;
          dragged.current = true;
          tab.classList.add("is-dragging");
          tab.setPointerCapture(pointerId);
        }
        if (!frame) frame = requestAnimationFrame(paint);
      };
      const finish = (ev?: PointerEvent) => {
        if (ev && ev.pointerId !== pointerId) return;
        if (frame) cancelAnimationFrame(frame);
        if (ev?.type === "pointerup" && dragged.current) {
          x = ev.clientX;
          paint();
          cancelAnimationFrame(frame);
          if (from !== to) onMoveTab(id, to);
        }
        tab.classList.remove("is-dragging");
        items.forEach(item => item.style.removeProperty("transform"));
        listeners.abort();
        if (tab.hasPointerCapture(pointerId)) tab.releasePointerCapture(pointerId);
        cancelDrag.current = null;
      };
      const listeners = new AbortController();
      const options = { signal: listeners.signal };
      cancelDrag.current = () => finish();
      window.addEventListener("pointermove", move, options);
      window.addEventListener("pointerup", finish, options);
      window.addEventListener("pointercancel", finish, options);
      tab.addEventListener("lostpointercapture", finish, options);
      window.addEventListener("blur", cancelDrag.current, options);
      window.addEventListener("keydown", ev => {
        if (ev.key === "Escape") finish();
      }, options);
    };

    const hasActiveTab = Boolean(activeTabId);

    // Sync Tauri v2 frameless window maximize state safely
    useEffect(() => {
      if (!nativeWin) return;
      let unlisten: (() => void) | undefined;
      let disposed = false;

      const syncMaximized = () => {
        void nativeWin
          .isMaximized()
          .then((max) => {
            if (!disposed) {
              setIsMaximized(Boolean(max));
              document.documentElement.toggleAttribute("data-window-maximized", Boolean(max));
            }
          })
          .catch(() => {});
      };
      syncMaximizedRef.current = syncMaximized;

      document.documentElement.setAttribute("data-frameless", "true");
      syncMaximized();
      void nativeWin
        .onResized(() => {
          syncMaximized();
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});

      return () => {
        disposed = true;
        syncMaximizedRef.current = () => {};
        unlisten?.();
        document.documentElement.removeAttribute("data-frameless");
        document.documentElement.removeAttribute("data-window-maximized");
      };
    }, [nativeWin]);

    // Close `⋯` document menu on Escape (via LIFO overlay stack) or outside click
    const [moreMenuPos, setMoreMenuPos] = useState<{ top: number; right: number } | null>(null);

    useLayoutEffect(() => {
      if (!moreOpen) {
        setMoreMenuPos(null);
        return;
      }
      const updatePos = () => {
        const rect = moreBtnRef.current?.getBoundingClientRect();
        if (!rect) return;
        setMoreMenuPos({
          top: Math.round(rect.bottom + 6),
          right: Math.max(8, Math.round(window.innerWidth - rect.right)),
        });
      };
      updatePos();
      window.addEventListener("resize", updatePos);
      return () => window.removeEventListener("resize", updatePos);
    }, [moreOpen]);

    useEffect(() => {
      if (!moreOpen) return;
      const release = registerBlockingOverlay("topbar-more-menu", {
        onEscape: () => setMoreOpen(false),
      });
      const onOutside = (ev: MouseEvent) => {
        const t = ev.target as Node | null;
        if (
          t &&
          !moreMenuRef.current?.contains(t) &&
          !moreBtnRef.current?.contains(t)
        ) {
          setMoreOpen(false);
        }
      };
      document.addEventListener("mousedown", onOutside, true);
      return () => {
        release();
        document.removeEventListener("mousedown", onOutside, true);
      };
    }, [moreOpen]);

    const handleMinimize = () => {
      void nativeWin?.minimize().catch(() => {});
    };

    const handleToggleMaximize = () => {
      if (!nativeWin) return;
      void nativeWin
        .toggleMaximize()
        .then(() => syncMaximizedRef.current())
        .catch(() => {});
    };

    const handleCloseWindow = () => {
      void nativeWin?.close().catch(() => {});
    };

    // Single source of truth for frameless titlebar drag & maximize (zero `data-tauri-drag-region`
    // conflict with Tauri's injected document listener):
    // - Double-click & rapid even clicks (2, 4, 6...) toggle maximize cleanly once per pair.
    // - Dragging only engages after >= 4px pointer movement (measured in screen coords so window
    //   resizes never false-trigger drag), keeping stationary clicks/rapid clicks out of Win32's
    //   modal WM_NCLBUTTONDOWN drag loop.
    const handleTitlebarMouseDown = (e: React.MouseEvent<HTMLElement>) => {
      if (!isDesktopWindow || !nativeWin || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          "button, input, a, .emde-tab, .emde-more-menu, .emde-mode-segment, .emde-win-controls"
        )
      ) {
        return;
      }
      cancelTitlebarDragRef.current?.();
      e.preventDefault();
      if (e.detail >= 2 && e.detail % 2 === 0) {
        handleToggleMaximize();
        return;
      }
      const startScreenX = e.screenX;
      const startScreenY = e.screenY;
      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const cleanup = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
        window.removeEventListener("blur", cleanup);
        window.removeEventListener("contextmenu", cleanup);
        if (cancelTitlebarDragRef.current === cleanup) {
          cancelTitlebarDragRef.current = null;
        }
      };
      const onMove = (ev: MouseEvent) => {
        if ((ev.buttons & 1) === 0) {
          cleanup();
          return;
        }
        const useClientFallback =
          startScreenX === 0 && startScreenY === 0 && ev.screenX === 0 && ev.screenY === 0;
        const dx = useClientFallback ? ev.clientX - startClientX : ev.screenX - startScreenX;
        const dy = useClientFallback ? ev.clientY - startClientY : ev.screenY - startScreenY;
        if (Math.hypot(dx, dy) >= 4) {
          cleanup();
          void nativeWin.startDragging().catch(() => {});
        }
      };
      cancelTitlebarDragRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
      window.addEventListener("blur", cleanup);
      window.addEventListener("contextmenu", cleanup);
    };

    const runMoreAction = (fn: () => void) => {
      setMoreOpen(false);
      fn();
    };

    return (
      <header
        className={`emde-topbar ${isDesktopWindow ? "is-desktop" : ""}`}
        data-testid="topbar"
        onMouseDown={handleTitlebarMouseDown}
      >
        <div className="emde-topbar-left">
          <img src="/emde-icon.svg" alt="EMDE" className="emde-topbar-brand-icon" />
          <button
            type="button"
            className={`emde-icon-btn ${sidebarOpen ? "active" : ""}`}
            onClick={onToggleSidebar}
            title="侧栏"
            aria-label="切换左侧栏"
          >
            <PanelLeft size={15} />
          </button>
          <button
            type="button"
            className="emde-ws-btn"
            onClick={onOpenWorkspace}
            title={workspaceRoot ? `${workspaceRoot}（点击切换目录）` : "打开工作区目录"}
          >
            <FolderOpen size={14} />
            <span className="emde-ws-name">{workspaceName}</span>
          </button>
        </div>

        <div className="emde-topbar-divider" />

        <div
          className="emde-tabs"
          role="tablist"
          onWheel={(e) => {
            if (!e.deltaX && !e.shiftKey && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={active}
                className={`emde-tab ${active ? "active" : ""} ${tab.externalPath ? "is-external" : ""}`}
                onPointerDown={(e) => beginTabDrag(e, tab.id)}
                onClick={() => { if (!dragged.current) onSelectTab(tab.id); }}
                onContextMenu={(e) => {
                  if (!onOpenContextMenu) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const fullPath = tab.externalPath
                    ? tab.externalPath
                    : !tab.isUntitled && workspaceRoot
                    ? `${workspaceRoot.replace(/\/+$/, "")}/${tab.relPath}`
                    : undefined;
                  onOpenContextMenu(
                    e.clientX,
                    e.clientY,
                    buildTabContextMenu({
                      tabName: tab.name,
                      canCloseOthers: tabs.length > 1,
                      onCloseTab: () => onCloseTab(tab.id),
                      onCloseOthers: () => onCloseOtherTabs?.(tab.id),
                      onCopyPath: () => writeClipboardSafe(tab.relPath),
                      onCopyFullPath:
                        fullPath && fullPath !== tab.relPath
                          ? () => writeClipboardSafe(fullPath)
                          : undefined,
                      onRevealInExplorer:
                        !tab.isUntitled && onRevealTabInExplorer
                          ? () => onRevealTabInExplorer(tab)
                          : undefined,
                      onSwitchToFileFolder:
                        tab.externalPath && onSwitchTabToFolder
                          ? () => onSwitchTabToFolder(tab)
                          : undefined,
                      onSaveAs: active ? onSaveAsDocument : undefined,
                      onPrint: active ? onPrintDocument : undefined,
                    })
                  );
                }}
                title={
                  tab.externalPath
                    ? `外部文件：${tab.externalPath}`
                    : tab.isUntitled
                    ? "未命名草稿（Ctrl+S 保存）"
                    : tab.relPath
                }
              >
                {markdownPath.test(tab.relPath) || tab.isUntitled ? (
                  <FileText size={12.5} className="emde-tab-icon" />
                ) : (
                  <Code2 size={12.5} className="emde-tab-icon" />
                )}
                <span className="emde-tab-title">{tab.name}</span>
                {tab.externalPath && <span className="emde-tab-ext-tag">外</span>}
                {tab.dirty && <span className="emde-tab-dirty" />}
                <button
                  type="button"
                  className="emde-tab-close"
                  aria-label={`关闭 ${tab.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                >
                  <X size={11.5} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="emde-tab-add-btn"
            onClick={onNewUntitledTab}
            title={`新建空白文档 (${modKey("N")})`}
            aria-label="新建空白文档"
          >
            <Plus size={13} />
          </button>
          <div className="emde-tabs-drag-spacer" data-testid="topbar-drag-spacer" />
        </div>

        <div className="emde-topbar-divider" />

        <div className="emde-topbar-right">
          <div className="emde-mode-segment" role="group" aria-label="三态视图切换">
            <button
              type="button"
              data-testid="mode-write"
              className={`emde-seg-btn ${viewMode === "write" ? "active" : ""}`}
              onClick={() => onChangeViewMode("write")}
            >
              专注写
            </button>
            <button
              type="button"
              data-testid="mode-read"
              className={`emde-seg-btn ${viewMode === "read" ? "active" : ""}`}
              onClick={() => onChangeViewMode("read")}
            >
              深度读
            </button>
            <button
              type="button"
              data-testid="mode-proofread"
              className={`emde-seg-btn ${viewMode === "proofread" ? "active" : ""}`}
              onClick={() => onChangeViewMode("proofread")}
            >
              校对
            </button>
          </div>

          {onToggleEditorMode && <button
            type="button"
            data-testid="toggle-editor-mode"
            className={`emde-pill-btn ${editorMode === "source" ? "active" : ""}`}
            onClick={onToggleEditorMode}
            title={editorMode === "source" ? "渲染" : "源码"}
          >
            {editorMode === "source" ? <Eye size={13.5} /> : <Code2 size={13.5} />}
            <span>{editorMode === "source" ? "渲染" : "源码"}</span>
          </button>}

          <button
            type="button"
            data-testid="open-command-palette"
            className="emde-search-btn"
            onClick={onOpenCommandPalette}
            title="命令面板"
          >
            <Search size={13.5} />
            <kbd>{modKey("K")}</kbd>
          </button>

          {viewMode !== "write" && (
            <button
              type="button"
              data-testid="toggle-right-sidebar"
              className={`emde-icon-btn ${rightSidebarOpen ? "active" : ""}`}
              onClick={onToggleRightSidebar}
              title="工程分屏"
              aria-label="切换工程分屏"
            >
              <PanelRight size={15} />
            </button>
          )}

          <div className="emde-more-wrap">
            <button
              ref={moreBtnRef}
              type="button"
              data-testid="topbar-more-btn"
              className={`emde-icon-btn ${moreOpen ? "active" : ""}`}
              onClick={() => setMoreOpen((v) => !v)}
              title="更多"
              aria-label="更多操作"
              aria-expanded={moreOpen}
            >
              <MoreHorizontal size={15} />
            </button>

            {moreOpen &&
              moreMenuPos &&
              typeof document !== "undefined" &&
              createPortal(
                <div
                  ref={moreMenuRef}
                  className="emde-more-menu"
                  data-testid="topbar-more-menu"
                  role="menu"
                  style={{ top: `${moreMenuPos.top}px`, right: `${moreMenuPos.right}px` }}
                >
                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  onClick={() => runMoreAction(onNewUntitledTab)}
                >
                  <FilePlus2 size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">新建文档</span>
                  <kbd className="emde-more-kbd">{modKey("N")}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  onClick={() => runMoreAction(onOpenFileDialog)}
                >
                  <FileText size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">打开文件…</span>
                  <kbd className="emde-more-kbd">{modKey("O")}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  onClick={() => runMoreAction(onOpenWorkspace)}
                >
                  <FolderOpen size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">打开目录…</span>
                  <kbd className="emde-more-kbd">{modKey("Shift+O")}</kbd>
                </button>
                {onReopenClosedTab && (
                  <button
                    type="button"
                    role="menuitem"
                    className="emde-more-item"
                    disabled={!canReopenClosedTab}
                    onClick={() => runMoreAction(onReopenClosedTab)}
                  >
                    <RotateCcw size={13.5} className="emde-more-icon" />
                    <span className="emde-more-label">重新打开已关闭标签</span>
                    <kbd className="emde-more-kbd">{modKey("Shift+T")}</kbd>
                  </button>
                )}

                <div className="emde-more-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  disabled={!hasActiveTab}
                  onClick={() => runMoreAction(onSaveDocument)}
                >
                  <Save size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">保存</span>
                  <kbd className="emde-more-kbd">{modKey("S")}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  disabled={!hasActiveTab}
                  onClick={() => runMoreAction(onSaveAsDocument)}
                >
                  <SaveAll size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">另存为…</span>
                  <kbd className="emde-more-kbd">{modKey("Shift+S")}</kbd>
                </button>
                {onToggleAutoSave && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={Boolean(autoSaveEnabled)}
                    data-testid="menu-toggle-autosave"
                    className="emde-more-item"
                    onClick={onToggleAutoSave}
                  >
                    <Check
                      size={13.5}
                      className="emde-more-icon"
                      style={{ opacity: autoSaveEnabled ? 1 : 0 }}
                    />
                    <span className="emde-more-label">自动保存</span>
                    <kbd className="emde-more-kbd">{autoSaveEnabled ? "已开" : "已关"}</kbd>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  data-testid="menu-print-pdf"
                  className="emde-more-item"
                  disabled={!hasActiveTab}
                  onClick={() => runMoreAction(onPrintDocument)}
                >
                  <Printer size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">打印 / 导出 PDF</span>
                  <kbd className="emde-more-kbd">{modKey("P")}</kbd>
                </button>
                {onExportInteractiveHtml && (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="menu-export-html"
                    className="emde-more-item"
                    disabled={!hasActiveTab}
                    onClick={() => runMoreAction(onExportInteractiveHtml)}
                  >
                    <FileCode2 size={13.5} className="emde-more-icon" />
                    <span className="emde-more-label">导出交互式 HTML…</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  disabled={!hasActiveTab}
                  onClick={() => runMoreAction(onOpenFind)}
                >
                  <Search size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">查找</span>
                  <kbd className="emde-more-kbd">{modKey("F")}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  disabled={!hasActiveTab}
                  onClick={() => runMoreAction(onOpenHistory)}
                >
                  <History size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">历史快照</span>
                </button>

                <div className="emde-more-divider" />

                <div className="emde-more-control-row">
                  <div className="emde-more-seg" role="group" aria-label="主题切换">
                    {(
                      [
                        { id: "light", label: "亮色" },
                        { id: "sepia", label: "护眼" },
                        { id: "dark", label: "暗色" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`emde-more-seg-btn ${theme === opt.id ? "active" : ""}`}
                        onClick={() => onChangeTheme(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="emde-more-control-row">
                  <div className="emde-more-seg" role="group" aria-label="栏宽切换">
                    {(
                      [
                        { id: "standard", label: "标准" },
                        { id: "wide", label: "宽幅" },
                        { id: "full", label: "铺满" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`reading-width-${opt.id}`}
                        className={`emde-more-seg-btn ${readingWidth === opt.id ? "active" : ""}`}
                        onClick={() => onChangeReadingWidth(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="emde-more-control-row is-compact">
                  <div className="emde-more-stepper is-full" role="group" aria-label="字号调整">
                    <button
                      type="button"
                      className="emde-more-step-btn"
                      disabled={fontSize <= FONT_SIZE_MIN}
                      onClick={() => onAdjustFontSize(-1)}
                      title="缩小"
                      aria-label="缩小字号"
                    >
                      <Minus size={12} />
                    </button>
                    <button
                      type="button"
                      className="emde-more-step-val"
                      onClick={onResetFontSize}
                      title="重置"
                    >
                      {fontSize}px
                    </button>
                    <button
                      type="button"
                      className="emde-more-step-btn"
                      disabled={fontSize >= FONT_SIZE_MAX}
                      onClick={() => onAdjustFontSize(1)}
                      title="放大"
                      aria-label="放大字号"
                    >
                      <Plus size={12} />
                    </button>
                  </div>
                </div>

                <div className="emde-more-divider" />

                {isDesktopWindow && (
                  <button
                    type="button"
                    role="menuitem"
                    className="emde-more-item"
                    onClick={() => runMoreAction(onOpenDesktopIntegration)}
                  >
                    <MonitorCog size={13.5} className="emde-more-icon" />
                    <span className="emde-more-label">Windows 系统集成…</span>
                  </button>
                )}

                <button
                  type="button"
                  role="menuitem"
                  className="emde-more-item"
                  onClick={() => runMoreAction(onOpenCommandPalette)}
                >
                  <Command size={13.5} className="emde-more-icon" />
                  <span className="emde-more-label">全部命令</span>
                  <kbd className="emde-more-kbd">{modKey("K")}</kbd>
                </button>
              </div>,
                document.body
              )}
          </div>
        </div>

        {isDesktopWindow && (
          <>
            <div className="emde-topbar-divider emde-win-divider" />
            <div className="emde-win-controls" data-testid="window-controls">
              <button
                type="button"
                className="emde-win-btn"
                onClick={handleMinimize}
                title="最小化"
                aria-label="最小化"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1 5h8" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className="emde-win-btn"
                onClick={handleToggleMaximize}
                title={isMaximized ? "还原" : "最大化"}
                aria-label={isMaximized ? "还原窗口" : "最大化窗口"}
              >
                {isMaximized ? (
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <path
                      d="M3 3V1.5h5.5V7H7M1.5 3H7v5.5H1.5z"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.1"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                    <rect
                      x="1.5"
                      y="1.5"
                      width="7"
                      height="7"
                      rx="1"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.1"
                    />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="emde-win-btn is-close"
                onClick={handleCloseWindow}
                title="关闭"
                aria-label="关闭窗口"
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path
                    d="M2 2l6 6M8 2L2 8"
                    stroke="currentColor"
                    strokeWidth="1.15"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            </div>
          </>
        )}
      </header>
    );
  }
);
