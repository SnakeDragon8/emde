import { describe, expect, it } from "vitest";
import { consumeWheelZoomDelta, createWheelZoomAccumulator } from "@/utils/wheelZoom";

describe("wheelZoom — deterministic Ctrl+Wheel & trackpad pinch accumulator", () => {
  it("steps exactly +/-1px per standard mouse wheel notch without residual drift", () => {
    const acc = createWheelZoomAccumulator();
    expect(consumeWheelZoomDelta(acc, -120, 0, 1000)).toBe(1);
    expect(acc.pendingDelta).toBe(0);
    expect(consumeWheelZoomDelta(acc, -100, 0, 1080)).toBe(1);
    expect(consumeWheelZoomDelta(acc, 120, 0, 1160)).toBe(-1);
    expect(acc.pendingDelta).toBe(0);
  });

  it("accumulates fractional trackpad pinch deltas cleanly and resets after idle", () => {
    const acc = createWheelZoomAccumulator();
    expect(consumeWheelZoomDelta(acc, -16, 0, 100)).toBe(0);
    expect(consumeWheelZoomDelta(acc, -16, 0, 120)).toBe(0);
    expect(consumeWheelZoomDelta(acc, -16, 0, 140)).toBe(1);

    // Partial delta followed by > 220ms idle resets accumulator
    expect(consumeWheelZoomDelta(acc, -30, 0, 200)).toBe(0);
    expect(consumeWheelZoomDelta(acc, -20, 0, 600)).toBe(0);
  });

  it("resets opposing momentum immediately on direction reversal and normalizes line/page modes", () => {
    const acc = createWheelZoomAccumulator();
    expect(consumeWheelZoomDelta(acc, -36, 0, 100)).toBe(0);
    // Reverse direction: opposing residual discarded so -36 + 24 doesn't swallow or bias
    expect(consumeWheelZoomDelta(acc, 24, 0, 130)).toBe(0);
    expect(acc.pendingDelta).toBe(24);
    expect(consumeWheelZoomDelta(acc, 24, 0, 150)).toBe(-1);

    // Line mode (deltaMode=1): -3 lines -> -96px -> single notch zoom-in
    expect(consumeWheelZoomDelta(acc, -3, 1, 500)).toBe(1);
    // Page mode (deltaMode=2): +1 page -> +120px -> single notch zoom-out
    expect(consumeWheelZoomDelta(acc, 1, 2, 800)).toBe(-1);
  });
});
