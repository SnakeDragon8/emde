import React, { useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, GitCompare, RefreshCw, RotateCcw, X } from "lucide-react";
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
  hasExternalConflict?: boolean;
  onOpenExternalConflict?: () => void;
  recoveryDraftCount?: number;
  onRecoverDrafts?: () => void;
  onDismissRecoveryDrafts?: () => void;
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
    hasExternalConflict = false,
    onOpenExternalConflict,
    recoveryDraftCount = 0,
    onRecoverDrafts,
    onDismissRecoveryDrafts,
    onResetFontSize,
    onMountFolderAsWorkspace,
    logs,
  }) => {
    const [logDrawerOpen, setLogDrawerOpen] = useState(false);
    const [driftDrawerOpen, setDriftDrawerOpen] = useState(false);
    const driftPopoverRef = useRef<HTMLDivElement | null>(null);
    const driftBtnRef = useRef<HTMLButtonElement | null>(null);
    const logDrawerRef = useRef<HTMLDivElement | null>(null);
    const logBtnRef = useRef<HTMLButtonElement | null>(null);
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
      const release = registerBlockingOverlay("status-drift-popover", {
        onEscape: () => setDriftDrawerOpen(false),
      });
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
      document.addEventListener("mousedown", onOutside, true);
      return () => {
        release();
        document.removeEventListener("mousedown", onOutside, true);
      };
    }, [driftDrawerOpen]);

    useEffect(() => {
      if (!logDrawerOpen) return;
      const release = registerBlockingOverlay("status-log-drawer", {
        onEscape: () => setLogDrawerOpen(false),
      });
      const onOutside = (ev: MouseEvent) => {
        const t = ev.target as Node | null;
        if (
          t &&
          !logDrawerRef.current?.contains(t) &&
          !logBtnRef.current?.contains(t)
        ) {
          setLogDrawerOpen(false);
        }
      };
      document.addEventListener("mousedown", onOutside, true);
      return () => {
        release();
        document.removeEventListener("mousedown", onOutside, true);
      };
    }, [logDrawerOpen]);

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
          <div ref={logDrawerRef} className="emde-log-drawer" data-testid="engine-log-drawer">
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
            {recoveryDraftCount > 0 && onRecoverDrafts && (
              <span className="emde-status-recovery-group" data-testid="status-draft-recovery">
                <button
                  type="button"
                  className="emde-status-recovery-btn"
                  data-testid="status-draft-recovery-btn"
                  onClick={onRecoverDrafts}
                  title="恢复上次异常退出前未保存的草稿"
                >
                  <RotateCcw size={11.5} />
                  <span>恢复草稿 ({recoveryDraftCount})</span>
                </button>
                {onDismissRecoveryDrafts && (
                  <button
                    type="button"
                    className="emde-status-recovery-dismiss"
                    data-testid="status-draft-recovery-dismiss"
                    onClick={onDismissRecoveryDrafts}
                    title="忽略并清理未恢复草稿"
                    aria-label="忽略未恢复草稿"
                  >
                    <X size={11} />
                  </button>
                )}
              </span>
            )}
            {hasExternalConflict && onOpenExternalConflict && (
              <button
                type="button"
                className="emde-status-drift-btn"
                data-testid="status-external-conflict"
                onClick={onOpenExternalConflict}
                title="当前文档已在外部被修改，点击按块审查并合并"
              >
                <GitCompare size={11.5} />
                <span>外部变更 · 审查</span>
              </button>
            )}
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
              ref={logBtnRef}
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
