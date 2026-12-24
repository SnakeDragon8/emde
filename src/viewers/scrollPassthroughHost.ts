import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface ScrollPassthroughOptions {
  /** Outer host element where the passthrough wrapper is appended. */
  container: HTMLElement;
  /** Inner interactive surface (sandboxed iframe, canvas hex viewer, layered annotation stage, etc.). */
  content: HTMLElement;
  /** Unique overlay bus ID used for LIFO Escape deactivation. */
  overlayId: string;
  /** Optional toolbar `Esc` button whose visibility mirrors active state. */
  escBtn?: HTMLButtonElement | null;
  /** Called whenever active state transitions (`true` = interactive, `false` = scroll passthrough). */
  onActiveChange?: (active: boolean) => void;
  /** Called right after clicking the passthrough shield activates the surface. */
  onActivate?: () => void;
  /** Optional double-click handler on the shield (e.g. switch preview back to source code). */
  onDoubleClick?: () => void;
  /** When true, prevents `Ctrl+Wheel` inside an active non-iframe host from hijacking document zoom. */
  yieldCtrlWheel?: boolean;
}

export interface ScrollPassthroughHandle {
  wrap: HTMLDivElement;
  isActive: () => boolean;
  activate: () => void;
  deactivate: () => void;
  destroy: () => void;
}

/**
 * Unified scroll-passthrough & click-to-activate host primitive shared across:
 * - HTML / SVG sandboxed iframes (`htmlSandboxPreview`, `DiagramEmbedNodeView`)
 * - Phase 3 interactive Canvas Hex / Layered Annotation viewers
 * - Phase 4 EasyEDA schematic/PCB & PDF datasheet viewers
 *
 * Guarantees smooth outer document scrolling by default, single-click activation,
 * click-outside deactivation, `Ctrl+Wheel` zoom yielding, LIFO `overlayBus` Escape stack,
 * and leak-free listener teardown.
 */
export function mountScrollPassthroughHost(
  opts: ScrollPassthroughOptions
): ScrollPassthroughHandle {
  const wrap = document.createElement("div");
  wrap.className = "emde-scroll-passthrough";
  wrap.setAttribute("data-sandbox-active", "false");

  const shield = document.createElement("div");
  shield.className = "emde-passthrough-shield";

  let active = false;
  let destroyed = false;
  let releaseOverlay: (() => void) | null = null;

  const setActive = (next: boolean) => {
    if (destroyed && next) return;
    if (active === next) return;
    active = next;
    wrap.setAttribute("data-sandbox-active", active ? "true" : "false");
    shield.style.display = active ? "none" : "block";
    if (opts.escBtn) {
      opts.escBtn.style.display = active ? "inline-flex" : "none";
    }
    if (active) {
      if (!releaseOverlay) {
        releaseOverlay = registerBlockingOverlay(opts.overlayId, {
          onEscape: () => setActive(false),
        });
      }
    } else if (releaseOverlay) {
      releaseOverlay();
      releaseOverlay = null;
    }
    opts.onActiveChange?.(active);
  };

  const onShieldClick = (e: MouseEvent) => {
    e.stopPropagation();
    setActive(true);
    opts.onActivate?.();
  };
  shield.addEventListener("click", onShieldClick);

  const onShieldDblClick = opts.onDoubleClick
    ? (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        opts.onDoubleClick?.();
      }
    : null;
  if (onShieldDblClick) {
    shield.addEventListener("dblclick", onShieldDblClick);
  }

  // Yield Ctrl+Wheel to the outer EMDE zoom controller rather than trapping it in active canvases.
  const onWrapWheel = opts.yieldCtrlWheel
    ? (e: WheelEvent) => {
        if (active && (e.ctrlKey || e.metaKey)) {
          // Allow bubble to window zoom listener while preventing local canvas pan handlers from swallowing it
          e.stopImmediatePropagation();
        }
      }
    : null;
  if (onWrapWheel) {
    wrap.addEventListener("wheel", onWrapWheel, { capture: true, passive: true });
  }

  const outsideClickHandler = (ev: MouseEvent) => {
    if (active && !wrap.contains(ev.target as Node)) {
      setActive(false);
    }
  };
  document.addEventListener("mousedown", outsideClickHandler);

  wrap.appendChild(opts.content);
  wrap.appendChild(shield);
  opts.container.appendChild(wrap);

  return {
    wrap,
    isActive: () => active,
    activate: () => setActive(true),
    deactivate: () => setActive(false),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      setActive(false);
      shield.removeEventListener("click", onShieldClick);
      if (onShieldDblClick) {
        shield.removeEventListener("dblclick", onShieldDblClick);
      }
      if (onWrapWheel) {
        wrap.removeEventListener("wheel", onWrapWheel, { capture: true });
      }
      document.removeEventListener("mousedown", outsideClickHandler);
      if (opts.escBtn) {
        opts.escBtn.style.display = "none";
      }
    },
  };
}
