import { EMDE_POPOVER_SETTLE_MS, EMDE_POPOVER_WARM_WINDOW_MS } from "@/utils/motion";

/**
 * Global Overlay Coordinator (strict mutual-exclusion & warm-handoff bus across EMDE):
 *
 * Tier A (Explicit/Blocking Overlays): ContextMenu, CommandPalette, FindBar, MathEditor, LinkPopover
 * Tier B (Passive Contextual Popovers): SelectionBubble, ChipQuickBar, CodeSelectionPopover, SourceQuickBar
 *
 * - Opening ANY Tier A overlay immediately dismisses all Tier B popovers and resets warm state.
 * - While a Tier B popover is already open (or just closed within `EMDE_POPOVER_WARM_WINDOW_MS`),
 *   switching selection to another target gets an instant `0ms` handoff so the floating bar glides
 *   effortlessly with the user's hand instead of stuttering through the 260ms cold-open delay.
 */

type Listener = () => void;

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
  if (hasBlockingOverlay()) return false;
  for (const el of dashboards) {
    // tabPopoverStore parks pinned cards from other documents with display:none.
    if (el.isConnected && el.style.display !== "none") return false;
  }
  return true;
}

const passiveDismissListeners = new Set<Listener>();
const activeBlockingOverlays = new Set<string>();
let activePassiveCount = 0;
let lastPassiveVisibleAt = 0;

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

export function registerBlockingOverlay(id: string): () => void {
  activeBlockingOverlays.add(id);
  dismissAllPassivePopovers();
  return () => {
    activeBlockingOverlays.delete(id);
  };
}

export function hasBlockingOverlay(): boolean {
  return activeBlockingOverlays.size > 0;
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
