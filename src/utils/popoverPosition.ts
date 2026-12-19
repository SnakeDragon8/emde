/**
 * Shared floating-popover placement engine:
 * Places the leftmost primary action ("复制" button) directly aligned with the mouse pointer's X
 * coordinate (zero horizontal travel), positioned cleanly just above the active selection line
 * without obscuring the selected token/text, flipping below if near the TopBar.
 */

/** Center X offset of the leftmost "复制" button inside `.emde-selection-bubble` / compact `.emde-code-popover` (4px padding + 13px half button). */
export const QUICK_BAR_COPY_OFFSET_X = 17;

/** Center X offset of the leftmost "复制" button inside `.emde-code-popover.is-numeric` (6px padding + 2px bar pad + 13px half button). */
export const NUMERIC_CARD_COPY_OFFSET_X = 21;

export interface PointerPoint {
  x: number;
  y: number;
}

export interface RectBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function computePointerAlignedLeft(params: {
  pointer: PointerPoint | null;
  fallbackX: number;
  copyOffsetX: number;
  estWidth: number;
  margin?: number;
}): number {
  const margin = params.margin ?? 12;
  const targetX = params.pointer ? params.pointer.x : params.fallbackX;
  const rawLeft = targetX - params.copyOffsetX;
  const maxLeft = Math.max(margin, window.innerWidth - params.estWidth - margin);
  return Math.round(Math.max(margin, Math.min(rawLeft, maxLeft)));
}

export function computePointerAlignedQuickBarPos(params: {
  pointer: PointerPoint | null;
  bounds: RectBounds;
  estWidth: number;
  barHeight?: number;
  gap?: number;
  copyOffsetX?: number;
}): { left: number; top: number } {
  const barHeight = params.barHeight ?? 36;
  const gap = params.gap ?? 8;
  const copyOffsetX = params.copyOffsetX ?? QUICK_BAR_COPY_OFFSET_X;

  const fallbackX = params.bounds.left + Math.min(params.bounds.right - params.bounds.left, 40) / 2;
  const left = computePointerAlignedLeft({
    pointer: params.pointer,
    fallbackX,
    copyOffsetX,
    estWidth: params.estWidth,
  });

  // For multi-line selections, anchor vertically near the pointer's line (while staying within bounds)
  let anchorTopLine = params.bounds.top;
  let anchorBottomLine = params.bounds.bottom;
  if (params.pointer && params.bounds.bottom - params.bounds.top > 36) {
    const clampedY = Math.max(
      params.bounds.top + 8,
      Math.min(params.bounds.bottom - 8, params.pointer.y)
    );
    anchorTopLine = clampedY - 12;
    anchorBottomLine = clampedY + 14;
  }

  const aboveTop = anchorTopLine - barHeight - gap;
  const top = aboveTop < 50 ? anchorBottomLine + gap : aboveTop;
  return { left, top: Math.round(top) };
}
