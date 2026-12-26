import { EMDE_POPOVER_SETTLE_MS, EMDE_POPOVER_WARM_WINDOW_MS } from "@/utils/motion";

/**
 * Global Overlay Coordinator (strict LIFO Escape stack, mutual-exclusion & warm-handoff bus):
 *
 * Tier A (Explicit/Blocking Overlays): ContextMenu, CommandPalette, FindBar, MathEditor,
 *         LinkPopover, LangPicker, HunkReviewModal, DesktopIntegrationModal, ImageLightbox
 * Tier B (Passive Contextual Popovers): SelectionBubble, ChipQuickBar, CodeSelectionPopover, SourceQuickBar
 *
 * - Blocking overlays register onto a LIFO stack with unique instance tokens so duplicate IDs
 *   never clobber each other and `Escape` deterministically dismisses ONLY the top-most layer.
 * - Opening ANY Tier A overlay immediately dismisses all Tier B popovers and resets warm state.
 * - While a Tier B popover is already open (or just closed within `EMDE_POPOVER_WARM_WINDOW_MS`),
 *   switching selection to another target gets an instant `0ms` handoff.
 */

type Listener = () => void;

export interface BlockingOverlayOptions {
  /** Invoked when Escape is pressed while this overlay is top-most on the LIFO stack. */
  onEscape?: () => void;
  /**
   * Whether this overlay suppresses passive `Ctrl+Hover` peeks while active.
   * Defaults to `true` for modals/popovers/iframes; set `false` for inline native viewers
   * (e.g. Hex / HexDiff) that participate in LIFO Escape without blocking numeric hover peeks.
   */
  blocksPeek?: boolean;
}

interface BlockingOverlayEntry {
  token: number;
  id: string;
  onEscape?: () => void;
  blocksPeek: boolean;
}

// Dashboards outrank passive previews, including requests still waiting for IPC.
const dashboards = new Set<HTMLElement>();
const peekDismissListeners = new Set<Listener>();

export function onDismissPeek(listener: Listener): () => void {
  peekDismissListeners.add(listener);
  return () => peekDismissListeners.delete(listener);
}

export function registerDashboard(el: HTMLElement): () => void {
  dashboards.add(el);
  for (const dismiss of peekDismissListeners) dismiss();
  return () => dashboards.delete(el);
}

export function canShowPeek(): boolean {
  if (blockingOverlayStack.some((e) => e.blocksPeek)) return false;
  for (const el of dashboards) {
    // tabPopoverStore parks pinned cards from other documents with display:none.
    if (el.isConnected && el.style.display !== "none") return false;
  }
  return true;
}

const passiveDismissListeners = new Set<Listener>();
const blockingOverlayStack: BlockingOverlayEntry[] = [];
let nextOverlayToken = 1;
let escapeListenerAttached = false;
let activePassiveCount = 0;
let lastPassiveVisibleAt = 0;

function ensureGlobalEscapeListener(): void {
  if (escapeListenerAttached || typeof window === "undefined") return;
  escapeListenerAttached = true;
  window.addEventListener(
    "keydown",
    (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (ev.isComposing || ev.keyCode === 229) return;
      const top = blockingOverlayStack[blockingOverlayStack.length - 1];
      if (!top?.onEscape) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      top.onEscape();
    },
    { capture: true }
  );
}

export function notifyPassivePopoverVisible(visible: boolean): void {
  if (visible) {
    activePassiveCount += 1;
    lastPassiveVisibleAt = Date.now();
  } else {
    activePassiveCount = Math.max(0, activePassiveCount - 1);
    if (lastPassiveVisibleAt > 0) {
      lastPassiveVisibleAt = Date.now();
    }
  }
}

export function resetPopoverWarmState(): void {
  lastPassiveVisibleAt = 0;
}

/**
 * Returns `0` when already in warm selection handoff (another popover is open or just closed <450ms ago),
 * otherwise returns the poised cold-open delay (`EMDE_POPOVER_SETTLE_MS = 260ms`).
 */
export function getPopoverSettleDelayMs(): number {
  if (activePassiveCount > 0) return 0;
  if (lastPassiveVisibleAt > 0 && Date.now() - lastPassiveVisibleAt <= EMDE_POPOVER_WARM_WINDOW_MS) {
    return 0;
  }
  return EMDE_POPOVER_SETTLE_MS;
}

export function registerBlockingOverlay(id: string, opts?: BlockingOverlayOptions): () => void {
  ensureGlobalEscapeListener();
  const token = nextOverlayToken++;
  const blocksPeek = opts?.blocksPeek !== false;
  blockingOverlayStack.push({ token, id, onEscape: opts?.onEscape, blocksPeek });
  if (blocksPeek) {
    dismissAllPassivePopovers();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const idx = blockingOverlayStack.findIndex((e) => e.token === token);
    if (idx >= 0) blockingOverlayStack.splice(idx, 1);
  };
}

export function hasBlockingOverlay(): boolean {
  return blockingOverlayStack.length > 0;
}

export function getTopBlockingOverlayId(): string | null {
  return blockingOverlayStack[blockingOverlayStack.length - 1]?.id ?? null;
}

export function dismissAllPassivePopovers(): void {
  resetPopoverWarmState();
  for (const dismiss of peekDismissListeners) dismiss();
  for (const fn of passiveDismissListeners) {
    fn();
  }
}

export function onDismissPassivePopovers(listener: Listener): () => void {
  passiveDismissListeners.add(listener);
  return () => {
    passiveDismissListeners.delete(listener);
  };
}
