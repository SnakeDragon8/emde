/**
 * Unified Lucide-matched SVG icon primitives & in-place micro-feedback helpers
 * for imperative ProseMirror/CodeMirror NodeViews and floating portals.
 *
 * Keeps icon weight, geometry, and copy-to-checkmark feedback 100% consistent
 * across CodeBlocks, Sidecar Diagrams, Number Inspector Cards, and Math editors.
 */

import { writeClipboardSafe } from "@/utils/copyFeedback";

export function svgIcon(size: number, inner: string, strokeWidth = 1.9): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}

export const ICON_COPY_12 = svgIcon(
  12,
  '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'
);

export const ICON_COPY_13 = svgIcon(
  13,
  '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'
);

export const ICON_CHECK_12 = svgIcon(12, '<polyline points="20 6 9 17 4 12"/>', 2.3);
export const ICON_CHECK_13 = svgIcon(13, '<polyline points="20 6 9 17 4 12"/>', 2.3);

export const ICON_CODE_13 = svgIcon(
  13,
  '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>'
);

export const ICON_EYE_13 = svgIcon(
  13,
  '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>'
);

export const ICON_EXTRACT_12 = svgIcon(
  12,
  '<path d="M7 17 17 7"/><path d="M7 7h10v10"/>'
);

export const ICON_RESTORE_12 = svgIcon(
  12,
  '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>'
);

export const ICON_SHIELD_12 = svgIcon(
  12,
  '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="M12 8v4"/><path d="M12 16h.01"/>'
);

export const ICON_CHEVRON_UP_13 = svgIcon(13, '<polyline points="18 15 12 9 6 15"/>');
export const ICON_CHEVRON_DOWN_13 = svgIcon(13, '<polyline points="6 9 12 15 18 9"/>');
export const ICON_WRAP_13 = svgIcon(
  13,
  '<line x1="3" x2="21" y1="6" y2="6"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><line x1="3" x2="10" y1="18" y2="18"/>'
);
export const ICON_LOCATE_13 = svgIcon(
  13,
  '<circle cx="12" cy="12" r="3"/><path d="M12 2v3"/><path d="M12 19v3"/><path d="M2 12h3"/><path d="M19 12h3"/>'
);
export const ICON_SYNC_12 = svgIcon(
  12,
  '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>'
);
export const ICON_STRUCT_12 = svgIcon(
  12,
  '<rect x="3" y="3" width="18" height="7" rx="1.5"/><rect x="3" y="14" width="10" height="7" rx="1.5"/><rect x="16" y="14" width="5" height="7" rx="1.5"/>'
);
export const ICON_PIN_12 = svgIcon(
  12,
  '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>'
);
export const ICON_X_12 = svgIcon(12, '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>');
export const ICON_SUN_13 = svgIcon(
  13,
  '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'
);
export const ICON_MOON_13 = svgIcon(
  13,
  '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'
);
export const ICON_FIT_13 = svgIcon(
  13,
  '<polyline points="7 8 3 12 7 16"/><polyline points="17 8 21 12 17 16"/><line x1="3" x2="21" y1="12" y2="12"/>'
);
export const ICON_EXPAND_13 = svgIcon(
  13,
  '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>'
);

const activeCopyTimers = new WeakMap<HTMLElement, number>();

export function resetCopyFeedback(
  triggerEl: HTMLElement,
  iconEl: HTMLElement,
  size: 12 | 13 = 13
): void {
  const prevTimer = activeCopyTimers.get(triggerEl);
  if (prevTimer) {
    window.clearTimeout(prevTimer);
    activeCopyTimers.delete(triggerEl);
  }
  triggerEl.classList.remove("copied");
  iconEl.innerHTML = size === 12 ? ICON_COPY_12 : ICON_COPY_13;
}

/**
 * Morphs a Copy icon button into a green Checkmark for 1000ms (without touching clipboard).
 * Used when copy was triggered externally (e.g., Ctrl+C or Context Menu Copy on a Class-B object).
 */
export function flashCopyFeedback(
  triggerEl: HTMLElement,
  iconEl: HTMLElement,
  size: 12 | 13 = 13
): void {
  const prevTimer = activeCopyTimers.get(triggerEl);
  if (prevTimer) window.clearTimeout(prevTimer);

  triggerEl.classList.add("copied");
  iconEl.innerHTML = size === 12 ? ICON_CHECK_12 : ICON_CHECK_13;

  const timer = window.setTimeout(() => {
    activeCopyTimers.delete(triggerEl);
    triggerEl.classList.remove("copied");
    iconEl.innerHTML = size === 12 ? ICON_COPY_12 : ICON_COPY_13;
  }, 1000);
  activeCopyTimers.set(triggerEl, timer);
}

/**
 * Unified Tier-1 in-place copy feedback across the entire app:
 * copies to clipboard and morphs the Copy icon into a green Checkmark for 1000ms
 * with zero bottom-right Toast interruption.
 */
export function copyWithInlineFeedback(
  text: string,
  triggerEl: HTMLElement,
  iconEl: HTMLElement,
  size: 12 | 13 = 13
): void {
  writeClipboardSafe(text);
  flashCopyFeedback(triggerEl, iconEl, size);
}
