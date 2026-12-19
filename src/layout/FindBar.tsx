import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ChevronUp, Replace, ReplaceAll, X } from "lucide-react";
import { registerBlockingOverlay } from "@/utils/overlayBus";
import { EMDE_EXPAND_DURATION_MS } from "@/utils/motion";

interface FindBarProps {
  open: boolean;
  query: string;
  matchCount: number;
  activeIndex: number;
  showReplace: boolean;
  replaceText: string;
  onChangeQuery: (q: string) => void;
  onChangeReplaceText: (v: string) => void;
  onToggleReplace: () => void;
  onPrev: () => void;
  onNext: () => void;
  onReplaceOne: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export const FindBar: React.FC<FindBarProps> = ({
  open,
  query,
  matchCount,
  activeIndex,
  showReplace,
  replaceText,
  onChangeQuery,
  onChangeReplaceText,
  onToggleReplace,
  onPrev,
  onNext,
  onReplaceOne,
  onReplaceAll,
  onClose,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const replaceRef = useRef<HTMLInputElement | null>(null);
  const [replaceMounted, setReplaceMounted] = useState(showReplace);
  const [replaceOpenVisual, setReplaceOpenVisual] = useState(showReplace);

  useEffect(() => {
    if (showReplace) {
      setReplaceMounted(true);
      const raf = requestAnimationFrame(() => setReplaceOpenVisual(true));
      return () => cancelAnimationFrame(raf);
    }
    setReplaceOpenVisual(false);
    const timer = window.setTimeout(() => setReplaceMounted(false), EMDE_EXPAND_DURATION_MS + 20);
    return () => window.clearTimeout(timer);
  }, [showReplace]);

  useEffect(() => {
    if (!open) return;
    const releaseOverlay = registerBlockingOverlay("find-bar");
    setTimeout(() => {
      if (showReplace && query.trim()) {
        replaceRef.current?.focus();
        replaceRef.current?.select();
      } else {
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    }, 10);
    return releaseOverlay;
  }, [open, showReplace]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="emde-findbar" data-testid="find-bar">
      <div className="emde-findbar-row">
        <button
          type="button"
          className="emde-find-btn"
          onClick={onToggleReplace}
          title={showReplace ? "收起替换" : "展开替换 (Ctrl+H)"}
          aria-label="切换替换"
        >
          <ChevronRight size={13} className={`emde-chevron-h ${showReplace ? "is-open" : ""}`} />
        </button>
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder="查找…"
          onChange={(e) => onChangeQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onClose();
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (e.shiftKey) onPrev();
              else onNext();
            }
          }}
        />
        <span className="emde-find-count" data-testid="find-count">
          {query.trim() ? `${matchCount > 0 ? activeIndex + 1 : 0}/${matchCount}` : ""}
        </span>
        <button
          type="button"
          className="emde-find-btn"
          onClick={onPrev}
          disabled={matchCount === 0}
          title="上一个 (Shift+Enter)"
          aria-label="上一个"
        >
          <ChevronUp size={14} />
        </button>
        <button
          type="button"
          className="emde-find-btn"
          onClick={onNext}
          disabled={matchCount === 0}
          title="下一个 (Enter)"
          aria-label="下一个"
        >
          <ChevronDown size={14} />
        </button>
        <button
          type="button"
          className="emde-find-btn"
          onClick={onClose}
          title="关闭 (Esc)"
          aria-label="关闭查找"
        >
          <X size={14} />
        </button>
      </div>
      {replaceMounted && (
        <div
          className={`emde-collapsible-grid ${replaceOpenVisual ? "is-open" : ""}`}
          aria-hidden={!showReplace}
        >
          <div className="emde-collapsible-inner">
            <div className="emde-findbar-row emde-findbar-replace-row" data-testid="replace-row">
              <span className="emde-find-spacer" />
              <input
                ref={replaceRef}
                type="text"
                tabIndex={showReplace ? 0 : -1}
                value={replaceText}
                placeholder="替换为…"
                onChange={(e) => onChangeReplaceText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    onClose();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    if (e.ctrlKey || e.metaKey) onReplaceAll();
                    else onReplaceOne();
                  }
                }}
              />
              <button
                type="button"
                className="emde-find-btn"
                tabIndex={showReplace ? 0 : -1}
                onClick={onReplaceOne}
                disabled={matchCount === 0}
                title="替换当前 (Enter)"
                aria-label="替换当前"
              >
                <Replace size={13.5} />
              </button>
              <button
                type="button"
                className="emde-find-btn"
                tabIndex={showReplace ? 0 : -1}
                onClick={onReplaceAll}
                disabled={matchCount === 0}
                title="全部替换 (Ctrl+Enter)"
                aria-label="全部替换"
              >
                <ReplaceAll size={13.5} />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
