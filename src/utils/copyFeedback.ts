/**
 * Unified Clipboard & Copy Feedback Primitives:
 * - Button copy: in-place green check (transparent bg, zero toast) via `copyWithInlineFeedback`
 * - Object/Chip copy: blue ring -> blue ring + calm blue fill (`.emde-chip-copied`)
 * - Text selection copy (Ctrl+C / ContextMenu Copy): subtle 180ms deepening pulse on the active selection layer
 */

export { copyWithInlineFeedback } from "@/utils/icons";

export function writeClipboardSafe(text: string): void {
  try {
    void navigator.clipboard?.writeText(text).catch(() => {});
  } catch {
    // Ignore restricted clipboard environments
  }
}

export async function readClipboardSafe(): Promise<string> {
  try {
    return (await navigator.clipboard?.readText()) || "";
  } catch {
    return "";
  }
}

/**
 * Triggers a crisp 180ms soft deepening pulse on a selection container
 * (ProseMirror `.emde-pm-selection-layer` or CodeMirror `.cm-selectionLayer`)
 * to confirm Ctrl+C / ContextMenu Copy without popping a disruptive toast.
 */
export function pulseSelectionCopy(selectionLayerEl: Element | null | undefined): void {
  if (!(selectionLayerEl instanceof HTMLElement)) return;
  selectionLayerEl.classList.remove("emde-copy-pulse");
  // Force reflow so consecutive Ctrl+C presses replay the pulse cleanly
  void selectionLayerEl.offsetWidth;
  selectionLayerEl.classList.add("emde-copy-pulse");
  const prevTimer = Number(selectionLayerEl.dataset.copyPulseTimer || "0");
  if (prevTimer) window.clearTimeout(prevTimer);
  const tid = window.setTimeout(() => {
    selectionLayerEl.classList.remove("emde-copy-pulse");
    delete selectionLayerEl.dataset.copyPulseTimer;
  }, 220);
  selectionLayerEl.dataset.copyPulseTimer = String(tid);
}
