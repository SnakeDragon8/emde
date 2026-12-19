import React, { useEffect, useRef } from "react";
import type { ContextMenuState } from "@/types/emde";
import { registerBlockingOverlay } from "@/utils/overlayBus";

interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({ menu, onClose }) => {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const releaseOverlay = registerBlockingOverlay("context-menu");
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      releaseOverlay();
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const estHeight = menu.items.length * 30 + 20;
  const clampedX = Math.min(menu.x, window.innerWidth - 224);
  const clampedY = Math.min(menu.y, window.innerHeight - estHeight);

  return (
    <div
      ref={ref}
      className="emde-context-menu"
      data-testid="context-menu"
      style={{ left: `${Math.max(8, clampedX)}px`, top: `${Math.max(8, clampedY)}px` }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {menu.items.map((item) => (
        <React.Fragment key={item.id}>
          {item.dividerBefore && <div className="emde-ctx-divider" />}
          <button
            type="button"
            disabled={item.disabled}
            className={`emde-ctx-item ${item.danger ? "danger" : ""}`}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.run();
            }}
          >
            <span>{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        </React.Fragment>
      ))}
    </div>
  );
};
