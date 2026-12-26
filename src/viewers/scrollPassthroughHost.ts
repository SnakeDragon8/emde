import { registerBlockingOverlay } from "@/utils/overlayBus";

export interface ScrollPassthroughOptions {
  /** Outer host element where the passthrough wrapper is appended. */
  container: HTMLElement;
  /** Inner interactive surface (sandboxed iframe, canvas hex viewer, layered annotation stage, etc.). */
  content: HTMLElement;
  /** Unique overlay bus ID used for LIFO Escape deactivation. */
  overlayId: string;
  /**
   * Activation strategy:
   * - `"shield"` (default): overlays a click-to-activate transparent shield (required for sandboxed iframes).
   * - `"native"`: no blocking shield — hover and first-click go directly to native DOM/Canvas controls while
   *   still locking/unlocking internal overflow scrolling and LIFO Escape deactivation cleanly.
   */
  mode?: "shield" | "native";
  /** Optional toolbar `Esc` button whose visibility mirrors active state. */
  escBtn?: HTMLButtonElement | null;
  /** Called whenever active state transitions (`true` = interactive, `false` = scroll passthrough). */
  onActiveChange?: (active: boolean) => void;
  /** Called right after clicking the passthrough shield activates the surface. */
  onActivate?: () => void;
  /** Called when Escape (via overlayBus) or `deactivate()` dismisses an active host. */
  onEscape?: () => void;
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
  const mode = opts.mode ?? "shield";
  const wrap = document.createElement("div");
  wrap.className = "emde-scroll-passthrough";
  wrap.setAttribute("data-passthrough-mode", mode);
  wrap.setAttribute("data-sandbox-active", "false");

  const shield = mode === "shield" ? document.createElement("div") : null;
  if (shield) {
    shield.className = "emde-passthrough-shield";
  }

  let active = false;
  let destroyed = false;
  let releaseOverlay: (() => void) | null = null;

  const setActive = (next: boolean) => {
    if (destroyed && next) return;
    if (active === next) return;
    active = next;
    wrap.setAttribute("data-sandbox-active", active ? "true" : "false");
    if (shield) {
      shield.style.display = active ? "none" : "block";
    }
    if (opts.escBtn && mode === "shield") {
      opts.escBtn.style.display = active ? "inline-flex" : "none";
    }
    if (active) {
      if (!releaseOverlay) {
        releaseOverlay = registerBlockingOverlay(opts.overlayId, {
          blocksPeek: mode !== "native",
          onEscape: () => {
            opts.onEscape?.();
            setActive(false);
          },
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
  if (shield) {
    shield.addEventListener("click", onShieldClick);
  }

  const onNativeMouseDown =
    mode === "native"
      ? () => {
          if (!active) {
            setActive(true);
            opts.onActivate?.();
          }
        }
      : null;
  if (onNativeMouseDown) {
    wrap.addEventListener("mousedown", onNativeMouseDown, { capture: true });
  }

  const onShieldDblClick =
    shield && opts.onDoubleClick
      ? (e: MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          opts.onDoubleClick?.();
        }
      : null;
  if (shield && onShieldDblClick) {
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
  if (shield) {
    wrap.appendChild(shield);
  }
  opts.container.appendChild(wrap);

  return {
    wrap,
    isActive: () => active,
    activate: () => setActive(true),
    deactivate: () => {
      if (active) {
        opts.onEscape?.();
      }
      setActive(false);
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      setActive(false);
      if (shield) {
        shield.removeEventListener("click", onShieldClick);
      }
      if (onNativeMouseDown) {
        wrap.removeEventListener("mousedown", onNativeMouseDown, { capture: true });
      }
      if (shield && onShieldDblClick) {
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
