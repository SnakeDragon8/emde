export interface WheelZoomAccumulator {
  pendingDelta: number;
  lastTimestamp: number;
}

export const WHEEL_ZOOM_STEP_THRESHOLD = 48;
export const WHEEL_ZOOM_RESET_IDLE_MS = 220;

export function createWheelZoomAccumulator(): WheelZoomAccumulator {
  return { pendingDelta: 0, lastTimestamp: 0 };
}

/**
 * Pure, deterministic Ctrl+Wheel / precision-trackpad pinch zoom step resolver:
 * - Normalizes pixel (0), line (1 -> *32), and page (2 -> *120) wheel delta modes
 * - Standard single mouse wheel notch (~100-120px) emits exactly +/- 1px with zero drift
 * - Smooth pinch-to-zoom accumulates fractional deltas cleanly and resets after brief idle (> 220ms)
 * - Returns font-size delta: positive zooms IN (wheel up), negative zooms OUT (wheel down), 0 waits
 */
export function consumeWheelZoomDelta(
  acc: WheelZoomAccumulator,
  deltaY: number,
  deltaMode: number,
  nowMs: number
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;

  if (acc.lastTimestamp > 0 && nowMs - acc.lastTimestamp > WHEEL_ZOOM_RESET_IDLE_MS) {
    acc.pendingDelta = 0;
  }
  acc.lastTimestamp = nowMs;

  const normalized =
    deltaMode === 1 ? deltaY * 32 : deltaMode === 2 ? deltaY * 120 : deltaY;

  if (acc.pendingDelta !== 0 && Math.sign(acc.pendingDelta) !== Math.sign(normalized)) {
    acc.pendingDelta = 0;
  }

  acc.pendingDelta += normalized;
  if (Math.abs(acc.pendingDelta) < WHEEL_ZOOM_STEP_THRESHOLD) {
    return 0;
  }

  const isSingleMouseNotch = Math.abs(normalized) >= 90 && Math.abs(normalized) <= 160;
  if (isSingleMouseNotch) {
    acc.pendingDelta = 0;
    return normalized < 0 ? 1 : -1;
  }

  const rawSteps = Math.trunc(acc.pendingDelta / WHEEL_ZOOM_STEP_THRESHOLD);
  const clampedSteps = Math.max(-2, Math.min(2, rawSteps));
  acc.pendingDelta -= rawSteps * WHEEL_ZOOM_STEP_THRESHOLD;
  return -clampedSteps;
}
