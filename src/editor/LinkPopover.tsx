import React, { useEffect, useRef, useState } from "react";
import { Check, Link2, Trash2, X } from "lucide-react";
import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface LinkPopoverState {
  left: number;
  top: number;
  from: number;
  to: number;
  initialHref: string;
  hasExistingLink: boolean;
}

interface LinkPopoverProps {
  state: LinkPopoverState | null;
  onConfirm: (from: number, to: number, href: string | null) => void;
  onClose: () => void;
}

export const LinkPopover: React.FC<LinkPopoverProps> = ({ state, onConfirm, onClose }) => {
  const [href, setHref] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!state) return;
    const releaseOverlay = registerBlockingOverlay("link-popover", { onEscape: onClose });
    setHref(state.initialHref || "https://");
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });

    const onOutsideDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("mousedown", onOutsideDown, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", onOutsideDown, true);
      releaseOverlay();
    };
  }, [state, onClose]);

  if (!state) return null;

  const commit = () => {
    const trimmed = href.trim();
    onConfirm(state.from, state.to, trimmed && trimmed !== "https://" ? trimmed : null);
  };

  return (
    <div
      ref={rootRef}
      className="emde-link-popover"
      data-testid="link-popover"
      style={{
        left: `${Math.max(12, Math.min(state.left, window.innerWidth - 310))}px`,
        top: `${Math.max(46, Math.min(state.top, window.innerHeight - 64))}px`,
      }}
    >
      <Link2 size={13.5} className="emde-link-popover-icon" />
      <input
        ref={inputRef}
        type="text"
        value={href}
        placeholder="https://..."
        onChange={(e) => setHref(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
      />
      <button
        type="button"
        className="emde-bubble-btn"
        onClick={commit}
        title="确认 (Enter)"
        aria-label="确认链接"
      >
        <Check size={13.5} />
      </button>
      {state.hasExistingLink && (
        <button
          type="button"
          className="emde-bubble-btn danger"
          onClick={() => onConfirm(state.from, state.to, null)}
          title="移除链接"
          aria-label="移除链接"
        >
          <Trash2 size={13} />
        </button>
      )}
      <button
        type="button"
        className="emde-bubble-btn"
        onClick={onClose}
        title="取消 (Esc)"
        aria-label="取消"
      >
        <X size={13.5} />
      </button>
    </div>
  );
};
