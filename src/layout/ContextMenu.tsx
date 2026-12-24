import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  CircleCheck,
  Clipboard,
  Code2,
  Copy,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Link2,
  List,
  ListOrdered,
  Pencil,
  Printer,
  Quote,
  Save,
  Scissors,
  TextSelect,
  Trash2,
  X,
} from "lucide-react";
import type {
  ContextMenuAction,
  ContextMenuEntry,
  ContextMenuIconId,
  ContextMenuState,
} from "@/types/emde";
import { registerBlockingOverlay } from "@/utils/overlayBus";

interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

const VIEWPORT_MARGIN = 8;

function renderMenuIcon(icon: ContextMenuIconId): React.ReactNode {
  switch (icon) {
    case "cut":
      return <Scissors size={15} strokeWidth={1.75} />;
    case "copy":
      return <Copy size={15} strokeWidth={1.75} />;
    case "paste":
      return <Clipboard size={15} strokeWidth={1.75} />;
    case "delete":
      return <Trash2 size={15} strokeWidth={1.75} />;
    case "select-all":
      return <TextSelect size={15} strokeWidth={1.75} />;
    case "edit":
      return <Pencil size={14.5} strokeWidth={1.75} />;
    case "file-plus":
      return <FilePlus size={15} strokeWidth={1.75} />;
    case "folder-plus":
      return <FolderPlus size={15} strokeWidth={1.75} />;
    case "folder-open":
      return <FolderOpen size={15} strokeWidth={1.75} />;
    case "close":
      return <X size={15} strokeWidth={1.85} />;
    case "printer":
      return <Printer size={15} strokeWidth={1.75} />;
    case "save":
      return <Save size={15} strokeWidth={1.75} />;
    case "bold":
      return <span className="emde-ctx-glyph emde-ctx-glyph-bold">B</span>;
    case "italic":
      return <span className="emde-ctx-glyph emde-ctx-glyph-italic">I</span>;
    case "code":
      return <Code2 size={15} strokeWidth={1.8} />;
    case "link":
      return <Link2 size={15} strokeWidth={1.8} />;
    case "quote":
      return <Quote size={14} strokeWidth={1.8} />;
    case "ordered-list":
      return <ListOrdered size={15} strokeWidth={1.8} />;
    case "bullet-list":
      return <List size={15} strokeWidth={1.8} />;
    case "task-list":
      return <CircleCheck size={15} strokeWidth={1.8} />;
  }
}

function isPointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): boolean {
  const sign = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) =>
    (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3);
  const d1 = sign(px, py, ax, ay, bx, by);
  const d2 = sign(px, py, bx, by, cx, cy);
  const d3 = sign(px, py, cx, cy, ax, ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

interface SubmenuPanelProps {
  parentItem: ContextMenuAction;
  anchorRect: DOMRect;
  parentPanelRect: DOMRect;
  onCloseAll: () => void;
  onSubmenuEnter: () => void;
  panelRef: React.RefObject<HTMLDivElement | null>;
}

const SubmenuPanel: React.FC<SubmenuPanelProps> = ({
  parentItem,
  anchorRect,
  parentPanelRect,
  onCloseAll,
  onSubmenuEnter,
  panelRef,
}) => {
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: parentPanelRect.right - 2,
    top: anchorRect.top - 5,
  });

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const openRight = parentPanelRect.right - 2;
    const openLeft = parentPanelRect.left - rect.width + 2;
    const left =
      openRight + rect.width <= window.innerWidth - VIEWPORT_MARGIN
        ? openRight
        : Math.max(VIEWPORT_MARGIN, openLeft);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    const top = Math.max(VIEWPORT_MARGIN, Math.min(anchorRect.top - 5, maxTop));
    setPos({ left, top });
  }, [anchorRect, parentPanelRect, parentItem.id, panelRef]);

  const items = parentItem.submenu ?? [];
  const hasCheckCol = items.some((entry) => entry.kind !== "icon-row" && entry.checked !== undefined);

  return (
    <div
      ref={panelRef}
      className="emde-context-menu emde-context-submenu"
      data-testid={`context-submenu-${parentItem.id}`}
      role="menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onSubmenuEnter}
    >
      {items.map((entry) => {
        if (entry.kind === "icon-row") {
          return (
            <React.Fragment key={entry.id}>
              {entry.dividerBefore && <div className="emde-ctx-divider" />}
              <div
                className="emde-ctx-icon-row"
                style={{
                  gridTemplateColumns: `repeat(${entry.columns ?? entry.buttons.length}, minmax(0, 1fr))`,
                }}
              >
                {entry.buttons.map((btn) => (
                  <button
                    key={btn.id}
                    type="button"
                    disabled={btn.disabled}
                    aria-label={btn.label}
                    aria-pressed={btn.active}
                    title={btn.shortcut ? `${btn.label} (${btn.shortcut})` : btn.label}
                    className={`emde-ctx-icon-btn${btn.active ? " is-active" : ""}${btn.danger ? " danger" : ""}`}
                    onClick={() => {
                      if (btn.disabled) return;
                      onCloseAll();
                      btn.run();
                    }}
                  >
                    {renderMenuIcon(btn.icon)}
                  </button>
                ))}
              </div>
            </React.Fragment>
          );
        }

        return (
          <React.Fragment key={entry.id}>
            {entry.dividerBefore && <div className="emde-ctx-divider" />}
            <button
              type="button"
              data-ctx-item={entry.id}
              disabled={entry.disabled}
              aria-pressed={entry.checked}
              className={`emde-ctx-item${entry.danger ? " danger" : ""}${entry.checked ? " is-checked" : ""}${hasCheckCol ? " has-check-col" : ""}`}
              onClick={() => {
                if (entry.disabled || !entry.run) return;
                onCloseAll();
                entry.run();
              }}
            >
              {hasCheckCol && (
                <i className="emde-ctx-check" aria-hidden="true">
                  {entry.checked ? <Check size={13} strokeWidth={2.2} /> : null}
                </i>
              )}
              <span className="emde-ctx-item-label">{entry.label}</span>
              {entry.shortcut && <kbd>{entry.shortcut}</kbd>}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
};

export const ContextMenu: React.FC<ContextMenuProps> = ({ menu, onClose }) => {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const subRef = useRef<HTMLDivElement | null>(null);
  const pointerHistoryRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const hoverDelayTimerRef = useRef<number>(0);

  const [rootPos, setRootPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 });
  const [openSub, setOpenSub] = useState<{
    item: ContextMenuAction;
    anchorRect: DOMRect;
    parentPanelRect: DOMRect;
  } | null>(null);
  const openSubRef = useRef(openSub);
  useLayoutEffect(() => {
    openSubRef.current = openSub;
  }, [openSub]);

  const clearHoverTimer = useCallback(() => {
    if (hoverDelayTimerRef.current) {
      window.clearTimeout(hoverDelayTimerRef.current);
      hoverDelayTimerRef.current = 0;
    }
  }, []);

  useEffect(() => {
    setOpenSub(null);
    clearHoverTimer();
  }, [menu, clearHoverTimer]);

  useEffect(() => {
    if (!menu) return;
    const releaseOverlay = registerBlockingOverlay("context-menu", { onEscape: onClose });
    const onDown = (e: MouseEvent) => {
      const node = e.target as Node;
      const inRoot = rootRef.current?.contains(node) ?? false;
      const inSub = subRef.current?.contains(node) ?? false;
      if (!inRoot && !inSub) {
        onClose();
      }
    };
    const onMove = (e: MouseEvent) => {
      pointerHistoryRef.current = { x: e.clientX, y: e.clientY };
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && openSubRef.current) {
        e.preventDefault();
        setOpenSub(null);
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearHoverTimer();
      releaseOverlay();
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menu, onClose, clearHoverTimer]);

  useLayoutEffect(() => {
    if (!menu || !rootRef.current) return;
    const rect = rootRef.current.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    setRootPos({
      left: Math.max(VIEWPORT_MARGIN, Math.min(menu.x, maxLeft)),
      top: Math.max(VIEWPORT_MARGIN, Math.min(menu.y, maxTop)),
    });
  }, [menu]);

  const openSubmenuForRow = useCallback(
    (item: ContextMenuAction, rowEl: HTMLElement) => {
      const panelEl = rootRef.current;
      if (!panelEl || !item.submenu || item.disabled) return;
      setOpenSub({
        item,
        anchorRect: rowEl.getBoundingClientRect(),
        parentPanelRect: panelEl.getBoundingClientRect(),
      });
    },
    []
  );

  const scheduleHoverTransition = useCallback(
    (e: React.MouseEvent<HTMLElement>, apply: () => void) => {
      clearHoverTimer();
      const subEl = subRef.current;
      if (openSub && subEl) {
        const subRect = subEl.getBoundingClientRect();
        const prev = pointerHistoryRef.current;
        const movingRight = subRect.left >= openSub.parentPanelRect.left;
        const cornerX = movingRight ? subRect.left : subRect.right;
        const inSafeCone = isPointInTriangle(
          e.clientX,
          e.clientY,
          prev.x,
          prev.y,
          cornerX,
          subRect.top - 12,
          cornerX,
          subRect.bottom + 12
        );
        if (inSafeCone) {
          hoverDelayTimerRef.current = window.setTimeout(() => {
            hoverDelayTimerRef.current = 0;
            apply();
          }, 145);
          return;
        }
      }
      apply();
    },
    [openSub, clearHoverTimer]
  );

  if (!menu) return null;

  const hasCheckCol = menu.items.some(
    (entry: ContextMenuEntry) => entry.kind !== "icon-row" && entry.checked !== undefined
  );

  return (
    <>
      <div
        ref={rootRef}
        className="emde-context-menu"
        data-testid="context-menu"
        role="menu"
        style={{ left: `${rootPos.left}px`, top: `${rootPos.top}px` }}
        onMouseDown={(e) => e.preventDefault()}
      >
        {menu.items.map((entry) => {
          if (entry.kind === "icon-row") {
            return (
              <React.Fragment key={entry.id}>
                {entry.dividerBefore && <div className="emde-ctx-divider" />}
                <div
                  className="emde-ctx-icon-row"
                  data-testid={`ctx-row-${entry.id}`}
                  style={{
                    gridTemplateColumns: `repeat(${entry.columns ?? entry.buttons.length}, minmax(0, 1fr))`,
                  }}
                  onMouseEnter={(e) => scheduleHoverTransition(e, () => setOpenSub(null))}
                >
                  {entry.buttons.map((btn) => (
                    <button
                      key={btn.id}
                      type="button"
                      disabled={btn.disabled}
                      aria-label={btn.label}
                      aria-pressed={btn.active}
                      title={btn.shortcut ? `${btn.label} (${btn.shortcut})` : btn.label}
                      className={`emde-ctx-icon-btn${btn.active ? " is-active" : ""}${btn.danger ? " danger" : ""}`}
                      onClick={() => {
                        if (btn.disabled) return;
                        onClose();
                        btn.run();
                      }}
                    >
                      {renderMenuIcon(btn.icon)}
                    </button>
                  ))}
                </div>
              </React.Fragment>
            );
          }

          const hasSub = Boolean(entry.submenu && entry.submenu.length > 0);
          const isSubOpen = openSub?.item.id === entry.id;

          return (
            <React.Fragment key={entry.id}>
              {entry.dividerBefore && <div className="emde-ctx-divider" />}
              <button
                type="button"
                data-ctx-item={entry.id}
                disabled={entry.disabled}
                aria-haspopup={hasSub ? "menu" : undefined}
                aria-expanded={hasSub ? isSubOpen : undefined}
                aria-pressed={entry.checked}
                className={`emde-ctx-item${entry.danger ? " danger" : ""}${isSubOpen ? " is-submenu-open" : ""}${entry.checked ? " is-checked" : ""}${hasCheckCol ? " has-check-col" : ""}`}
                onMouseEnter={(e) => {
                  const targetEl = e.currentTarget;
                  if (hasSub) {
                    scheduleHoverTransition(e, () => openSubmenuForRow(entry, targetEl));
                  } else {
                    scheduleHoverTransition(e, () => setOpenSub(null));
                  }
                }}
                onClick={(e) => {
                  if (entry.disabled) return;
                  if (hasSub) {
                    openSubmenuForRow(entry, e.currentTarget);
                    return;
                  }
                  if (!entry.run) return;
                  onClose();
                  entry.run();
                }}
              >
                {hasCheckCol && (
                  <i className="emde-ctx-check" aria-hidden="true">
                    {entry.checked ? <Check size={13} strokeWidth={2.2} /> : null}
                  </i>
                )}
                <span className="emde-ctx-item-label">{entry.label}</span>
                {entry.shortcut && <kbd>{entry.shortcut}</kbd>}
                {hasSub && (
                  <i className="emde-ctx-chevron" aria-hidden="true">
                    <ChevronRight size={13} strokeWidth={2} />
                  </i>
                )}
              </button>
            </React.Fragment>
          );
        })}
      </div>

      {openSub && (
        <SubmenuPanel
          parentItem={openSub.item}
          anchorRect={openSub.anchorRect}
          parentPanelRect={openSub.parentPanelRect}
          onCloseAll={onClose}
          onSubmenuEnter={clearHoverTimer}
          panelRef={subRef}
        />
      )}
    </>
  );
};
