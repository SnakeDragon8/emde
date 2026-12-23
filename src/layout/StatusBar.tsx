import React, { useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, RefreshCw, X } from "lucide-react";
import type { AnchorCheckResult, EngineLogEntry, ReadingWidth } from "@/types/emde";
import { isCtrlLocked, setCtrlLocked, subscribeCtrlLock } from "@/codeblock/ctrlHoverPeek";
import { inputCaretController, type CaretSnapshot } from "@/utils/inputCaretController";
import { registerBlockingOverlay } from "@/utils/overlayBus";

interface StatusBarProps {
  relPath: string | null;
  content: string;
  dirty: boolean;
  hasWorkspaceConfig: boolean;
  fontSize: number;
  readingWidth?: ReadingWidth;
  onCycleReadingWidth?: () => void;
  engineLabel?: string;
  engineTitle?: string;
  driftedAnchors?: AnchorCheckResult[];
  onFocusDriftAnchor?: (src: string, locatorLabel: string) => void;
  onSyncDriftAnchor?: (src: string, locatorLabel: string) => void;
  onSyncAllDrifted?: () => void;
  onResetFontSize: () => void;
  onMountFolderAsWorkspace?: () => void;
  logs: EngineLogEntry[];
}

export const StatusBar: React.FC<StatusBarProps> = React.memo(
  ({
    relPath,
    content,
    dirty,
    hasWorkspaceConfig,
    fontSize,
    readingWidth = "standard",
    onCycleReadingWidth,
    engineLabel,
    engineTitle,
    driftedAnchors = [],
    onFocusDriftAnchor,
    onSyncDriftAnchor,
    onSyncAllDrifted,
    onResetFontSize,
    onMountFolderAsWorkspace,
    logs,
  }) => {
    const [logDrawerOpen, setLogDrawerOpen] = useState(false);
    const [driftDrawerOpen, setDriftDrawerOpen] = useState(false);
    const driftPopoverRef = useRef<HTMLDivElement | null>(null);
    const driftBtnRef = useRef<HTMLButtonElement | null>(null);
    const [caretSnap, setCaretSnap] = useState<CaretSnapshot>(() =>
      inputCaretController.getSnapshot()
    );
    const [ctrlLocked, setCtrlLockedState] = useState<boolean>(() => isCtrlLocked());

    useEffect(() => {
      return inputCaretController.subscribe(setCaretSnap);
    }, []);

    useEffect(() => {
      return subscribeCtrlLock(setCtrlLockedState);
    }, []);

    useEffect(() => {
      if (driftedAnchors.length === 0 && driftDrawerOpen) {
        setDriftDrawerOpen(false);
      }
    }, [driftedAnchors.length, driftDrawerOpen]);

    useEffect(() => {
      if (!driftDrawerOpen) return;
      const release = registerBlockingOverlay("status-drift-popover");
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          setDriftDrawerOpen(false);
        }
      };
      const onOutside = (ev: MouseEvent) => {
        const t = ev.target as Node | null;
        if (
          t &&
          !driftPopoverRef.current?.contains(t) &&
          !driftBtnRef.current?.contains(t)
        ) {
          setDriftDrawerOpen(false);
        }
      };
      window.addEventListener("keydown", onKey);
      document.addEventListener("mousedown", onOutside, true);
      return () => {
        release();
        window.removeEventListener("keydown", onKey);
        document.removeEventListener("mousedown", onOutside, true);
      };
    }, [driftDrawerOpen]);

    const { lines, chars } = useMemo(() => {
      if (!content) return { lines: 0, chars: 0 };
      let count = 1;
      for (let i = 0; i < content.length; i++) {
        if (content.charCodeAt(i) === 10) count++;
      }
      return { lines: count, chars: content.length };
    }, [content]);

    const inputLabel =
      caretSnap.inputState === "caps"
        ? "CAPS"
        : caretSnap.inputState === "zh"
        ? "中"
        : "EN";

    return (
      <>
        {driftDrawerOpen && driftedAnchors.length > 0 && (
          <div
            ref={driftPopoverRef}
            className="emde-drift-popover emde-view-enter"
            data-testid="status-drift-popover"
          >
            <div className="emde-log-drawer-head">
              <span>源码漂移 · {driftedAnchors.length}</span>
              <div className="emde-drift-popover-head-actions">
                {onSyncAllDrifted && (
                  <button
                    type="button"
                    className="emde-drift-popover-sync-all"
                    data-testid="status-drift-sync-all"
                    onClick={() => {
                      onSyncAllDrifted();
                      setDriftDrawerOpen(false);
                    }}
                  >
                    <RefreshCw size={12} />
                    <span>全部同步</span>
                  </button>
                )}
                <button
                  type="button"
                  className="emde-text-btn"
                  onClick={() => setDriftDrawerOpen(false)}
                  aria-label="关闭漂移列表"
                >
                  <X size={13.5} />
                </button>
              </div>
            </div>
            <div className="emde-drift-popover-list">
              {driftedAnchors.map((item) => {
                const fileName = item.src.split("/").pop() || item.src;
                const diffStats = item.diff
                  ? `+${item.diff.added}/-${item.diff.removed}`
                  : "";
                return (
                  <div
                    key={`${item.src}:${item.locatorLabel}:${item.anchorLine}`}
                    className="emde-drift-popover-row"
                  >
                    <button
                      type="button"
                      className="emde-drift-popover-jump"
                      onClick={() => {
                        onFocusDriftAnchor?.(item.src, item.locatorLabel);
                        setDriftDrawerOpen(false);
                      }}
                      title={`${item.src} › ${item.locatorLabel}`}
                    >
                      <span className="emde-drift-popover-file">{fileName}</span>
                      <span className="emde-src-sep">›</span>
                      <span className="emde-drift-popover-sym">{item.locatorLabel}</span>
                      {diffStats && (
                        <span className="emde-drift-popover-stats">{diffStats}</span>
                      )}
                    </button>
                    {onSyncDriftAnchor && (
                      <button
                        type="button"
                        className="emde-drift-popover-sync-one"
                        onClick={() => {
                          onSyncDriftAnchor(item.src, item.locatorLabel);
                        }}
                      >
                        同步
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {logDrawerOpen && (
          <div className="emde-log-drawer" data-testid="engine-log-drawer">
            <div className="emde-log-drawer-head">
              <span>运行日志</span>
              <button type="button" onClick={() => setLogDrawerOpen(false)}>
                <X size={13.5} />
              </button>
            </div>
            <div className="emde-log-list">
              {logs.map((entry) => (
                <div key={entry.id} className="emde-log-row">
                  <span className="emde-log-time">{entry.time}</span>
                  <span className="emde-log-src">{entry.source}</span>
                  <span className="emde-log-msg">{entry.message}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        <footer className="emde-statusbar" data-testid="statusbar">
          <div className="emde-status-left">
            <span className="emde-status-path">
              {relPath || "—"}
              {dirty ? " •" : ""}
            </span>
          </div>
          <div className="emde-status-right">
            {ctrlLocked && (
              <button
                type="button"
                className="emde-status-ctrl-lock"
                data-testid="status-ctrl-lock"
                onClick={() => setCtrlLocked(false)}
                title="持续 Ctrl 探索模式已开启（单击 Ctrl、Esc 或点击此处退出）"
              >
                <span className="emde-status-ctrl-dot" />
                <span>Ctrl 锁定</span>
              </button>
            )}
            {readingWidth !== "standard" && onCycleReadingWidth && (
              <button
                type="button"
                className="emde-status-zoom"
                data-testid="status-reading-width"
                onClick={onCycleReadingWidth}
                title="点击切换栏宽（标准 / 宽幅 / 铺满）"
              >
                {readingWidth === "full" ? "铺满" : "宽幅"}
              </button>
            )}
            {fontSize !== 16 && (
              <button
                type="button"
                className="emde-status-zoom"
                onClick={onResetFontSize}
                title="重置字号"
              >
                {fontSize}px
              </button>
            )}
            {driftedAnchors.length > 0 && (
              <button
                ref={driftBtnRef}
                type="button"
                className={`emde-status-drift-btn ${driftDrawerOpen ? "active" : ""}`}
                data-testid="status-drift-count"
                onClick={() => {
                  setLogDrawerOpen(false);
                  setDriftDrawerOpen((v) => !v);
                }}
              >
                {driftedAnchors.length} 处漂移
              </button>
            )}
            <button
              type="button"
              className={`emde-status-caret-pill state-${caretSnap.inputState}`}
              data-testid="status-caret-pill"
              onClick={() => inputCaretController.toggleCaretMode()}
            >
              <span
                className={`emde-status-caret-glyph ${
                  caretSnap.caretMode === "overtype" ? "is-block" : ""
                }`}
              />
              <span>{inputLabel}</span>
              {caretSnap.caretMode === "overtype" && (
                <span className="emde-status-ovr">OVR</span>
              )}
            </button>
            <span className="emde-status-metrics">
              {lines} 行 · {chars.toLocaleString()} 字
            </span>
            {onMountFolderAsWorkspace && (
              <button
                type="button"
                className="emde-status-mount-btn"
                data-testid="status-mount-workspace-btn"
                title="将当前文件所在目录挂载为工作区，启用全工程符号跳转与头文件索引"
                onClick={onMountFolderAsWorkspace}
              >
                <FolderOpen size={11.5} />
                <span>挂载为工作区</span>
              </button>
            )}
            <button
              type="button"
              className="emde-status-engine-btn"
              data-testid="status-engine-btn"
              title={engineTitle}
              onClick={() => {
                setDriftDrawerOpen(false);
                setLogDrawerOpen((v) => !v);
              }}
            >
              <span className="emde-status-dot ok" />
              <span>{engineLabel || (hasWorkspaceConfig ? "工作区" : "单文件")}</span>
            </button>
          </div>
        </footer>
      </>
    );
  }
);
