import { fileLanguage } from "@/services/fileLanguage";
import React, { useEffect, useRef, useState } from "react";
import { Check, Clock, GitCompare, RotateCcw, X } from "lucide-react";
import type { HistoryEntry, TextDiffResult } from "@/types/emde";
import { bridge } from "@/services/bridge";
import { registerBlockingOverlay } from "@/utils/overlayBus";
import { syntaxKindToClass, tokenizeCodeLine } from "@/utils/syntaxHighlight";

export type HunkReviewMode =
  | null
  | {
      kind: "external";
      tabId: string;
      docRelPath: string;
      localContent: string;
      diskContent: string;
    }
  | {
      kind: "history";
      tabId: string;
      docRelPath: string;
      currentContent: string;
    };

interface HunkReviewModalProps {
  mode: HunkReviewMode;
  onClose: () => void;
  onApplyContent: (nextContent: string, toastMessage: string) => void;
  onKeepLocalExternal?: () => void;
}

export const HunkReviewModal: React.FC<HunkReviewModalProps> = ({
  mode,
  onClose,
  onApplyContent,
  onKeepLocalExternal,
}) => {
  const [diff, setDiff] = useState<TextDiffResult | null>(null);
  const [selectedHunks, setSelectedHunks] = useState<Set<string>>(new Set());
  const [snapshots, setSnapshots] = useState<HistoryEntry[]>([]);
  const [activeSnapId, setActiveSnapId] = useState<string | null>(null);
  const [activeSnapContent, setActiveSnapContent] = useState<string | null>(null);
  const autoSkippedIdenticalRef = useRef(false);

  useEffect(() => {
    if (!mode) return;
    return registerBlockingOverlay("hunk-review", { onEscape: onClose });
  }, [mode, onClose]);

  useEffect(() => {
    autoSkippedIdenticalRef.current = false;
    if (!mode) {
      setDiff(null);
      setSnapshots([]);
      setActiveSnapId(null);
      setActiveSnapContent(null);
      return;
    }

    let cancelled = false;
    if (mode.kind === "external") {
      void bridge
        .computeTextDiff(mode.localContent, mode.diskContent, 2)
        .then((res) => {
          if (cancelled) return;
          setDiff(res);
          setSelectedHunks(new Set(res.hunks.map((h) => h.id)));
        })
        .catch(() => {});
    } else {
      void bridge
        .listDocSnapshots(mode.docRelPath)
        .then((list) => {
          if (cancelled) return;
          setSnapshots(list);
          if (list.length > 0) {
            setActiveSnapId(list[0].id);
          } else {
            setActiveSnapId(null);
            setActiveSnapContent(null);
            setDiff(null);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [mode]);

  useEffect(() => {
    if (!mode || mode.kind !== "history" || !activeSnapId) return;
    let cancelled = false;
    void bridge
      .readDocSnapshot(mode.docRelPath, activeSnapId)
      .then(async (snapContent) => {
        if (cancelled) return;
        // On initial open, if the newest snapshot is identical to the current buffer,
        // automatically jump to the previous snapshot so the user sees a meaningful diff immediately.
        if (
          !autoSkippedIdenticalRef.current &&
          snapContent === mode.currentContent &&
          snapshots.length > 1 &&
          snapshots[0]?.id === activeSnapId
        ) {
          autoSkippedIdenticalRef.current = true;
          setActiveSnapId(snapshots[1].id);
          return;
        }
        autoSkippedIdenticalRef.current = true;
        setActiveSnapContent(snapContent);
        const res = await bridge.computeTextDiff(mode.currentContent, snapContent, 2);
        if (!cancelled) {
          setDiff(res);
          setSelectedHunks(new Set(res.hunks.map((h) => h.id)));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mode, activeSnapId, snapshots]);

  if (!mode) return null;

  const toggleHunk = (id: string) => {
    setSelectedHunks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleApplyExternal = async (all: boolean) => {
    if (mode.kind !== "external" || !diff) return;
    const ids = all ? diff.hunks.map((h) => h.id) : Array.from(selectedHunks);
    if (ids.length === 0) {
      onClose();
      return;
    }
    try {
      const merged = await bridge.applyTextHunks(mode.localContent, mode.diskContent, ids, 2);
      onApplyContent(merged, `已合并 ${ids.length} 处外部变更（Ctrl+Z 可撤回）`);
      onClose();
    } catch {
      // Keep modal open safely if IPC fails.
    }
  };

  const handleRestoreSnapshot = async (all: boolean) => {
    if (mode.kind !== "history" || activeSnapContent === null) return;
    if (all || !diff || diff.hunks.length === 0) {
      onApplyContent(activeSnapContent, "已恢复所选历史快照（Ctrl+Z 可撤回）");
      onClose();
      return;
    }
    const ids = Array.from(selectedHunks);
    if (ids.length === 0) {
      onClose();
      return;
    }
    try {
      const merged = await bridge.applyTextHunks(mode.currentContent, activeSnapContent, ids, 2);
      onApplyContent(merged, `已按块恢复 ${ids.length} 处历史变更（Ctrl+Z 可撤回）`);
      onClose();
    } catch {
      // Keep modal open safely if IPC fails.
    }
  };

  const formatTime = (iso: string) => {
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      const timeStr = d.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const now = new Date();
      const dayStart = (dt: Date) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
      const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
      if (diffDays === 0) return `今天 ${timeStr}`;
      if (diffDays === 1) return `昨天 ${timeStr}`;
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      return `${mm}-${dd} ${timeStr}`;
    } catch {
      return iso;
    }
  };

  const reasonLabel = (r: string) =>
    r === "external"
      ? "外部变更"
      : r === "sync"
        ? "源码同步"
        : r === "manual"
          ? "手动快照"
          : "保存";

  const diffLang = fileLanguage(mode.docRelPath);

  const renderDiffCode = (text: string) => {
    const tokens = tokenizeCodeLine(text, diffLang);
    return tokens.map((tok, i) => {
      const cls = syntaxKindToClass(tok.kind);
      return cls ? (
        <span key={i} className={cls}>
          {tok.text}
        </span>
      ) : (
        <React.Fragment key={i}>{tok.text}</React.Fragment>
      );
    });
  };

  return (
    <div
      className="emde-modal-backdrop"
      data-testid="hunk-review-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="emde-hunk-modal">
        <div className="emde-hunk-modal-head">
          <div className="emde-hunk-modal-title">
            {mode.kind === "external" ? <GitCompare size={15} /> : <Clock size={15} />}
            <span>
              {mode.kind === "external"
                ? `外部变更按块审查 · ${mode.docRelPath}`
                : `本地历史快照 · ${mode.docRelPath}`}
            </span>
          </div>
          <div className="emde-hunk-modal-actions">
            {mode.kind === "external" ? (
              <>
                {onKeepLocalExternal && (
                  <button
                    type="button"
                    className="emde-secondary-btn emde-btn-compact"
                    data-testid="hunk-keep-local"
                    onClick={onKeepLocalExternal}
                    title="放弃外部磁盘更改，保留当前本地内容"
                  >
                    <span>保留本地</span>
                  </button>
                )}
                <button
                  type="button"
                  className="emde-secondary-btn emde-btn-compact"
                  data-testid="hunk-apply-selected"
                  onClick={() => void handleApplyExternal(false)}
                  disabled={!diff || selectedHunks.size === 0}
                >
                  <Check size={13} />
                  <span>合并已选 ({selectedHunks.size})</span>
                </button>
                <button
                  type="button"
                  className="emde-primary-btn emde-btn-compact"
                  data-testid="hunk-apply-all"
                  onClick={() => void handleApplyExternal(true)}
                  disabled={!diff || diff.identical}
                >
                  <span>全部接受</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="emde-secondary-btn emde-btn-compact"
                  data-testid="history-apply-selected"
                  onClick={() => void handleRestoreSnapshot(false)}
                  disabled={!diff || diff.identical || selectedHunks.size === 0}
                >
                  <Check size={13} />
                  <span>应用已选 ({selectedHunks.size})</span>
                </button>
                <button
                  type="button"
                  className="emde-primary-btn emde-btn-compact"
                  data-testid="history-restore-full"
                  onClick={() => void handleRestoreSnapshot(true)}
                  disabled={activeSnapContent === null || Boolean(diff?.identical)}
                >
                  <RotateCcw size={13} />
                  <span>恢复整份快照</span>
                </button>
              </>
            )}
            <button
              type="button"
              className="emde-icon-btn"
              onClick={onClose}
              aria-label="关闭"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className={`emde-hunk-modal-body ${mode.kind === "history" ? "with-sidebar" : ""}`}>
          {mode.kind === "history" && (
            <div className="emde-history-list" data-testid="history-snapshot-list">
              {snapshots.length === 0 ? (
                <div className="emde-empty-minimal">暂无历史快照</div>
              ) : (
                snapshots.map((snap) => (
                  <button
                    key={snap.id}
                    type="button"
                    className={`emde-history-item ${activeSnapId === snap.id ? "active" : ""}`}
                    onClick={() => setActiveSnapId(snap.id)}
                  >
                    <div className="emde-history-item-top">
                      <span className="emde-history-time">{formatTime(snap.timestamp)}</span>
                      <span className="emde-prop-tag">{reasonLabel(snap.reason)}</span>
                    </div>
                    <div className="emde-history-preview">{snap.preview || "—"}</div>
                    <div className="emde-history-meta">{snap.lineCount} 行</div>
                  </button>
                ))
              )}
            </div>
          )}

          <div className="emde-hunk-diff-pane">
            {!diff || diff.identical ? (
              <div className="emde-empty-ok">
                <Check size={15} />
                <span>与当前内容一致</span>
              </div>
            ) : (
              diff.hunks.map((hunk) => {
                const checked = selectedHunks.has(hunk.id);
                return (
                  <div
                    key={hunk.id}
                    className={`emde-hunk-card ${checked ? "is-selected" : ""}`}
                    data-testid={`hunk-card-${hunk.id}`}
                  >
                    <div className="emde-hunk-card-head">
                      <span className="emde-diff-hunk-head">{hunk.header}</span>
                      <button
                        type="button"
                        className={`emde-hunk-toggle ${checked ? "active" : ""}`}
                        onClick={() => toggleHunk(hunk.id)}
                      >
                        {checked ? "已选接受" : "保留本地"}
                      </button>
                    </div>
                    <div className="emde-diff-lines">
                      {hunk.lines.map((l, idx) => (
                        <div key={idx} className={`emde-diff-line is-${l.kind}`}>
                          <span className="emde-diff-lno">{l.newLine ?? l.oldLine ?? ""}</span>
                          <span className="emde-diff-gutter">
                            {l.kind === "insert" ? "+" : l.kind === "delete" ? "−" : " "}
                          </span>
                          <code>{renderDiffCode(l.text)}</code>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
