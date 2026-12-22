// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  isCtrlLocked,
  isCtrlNavActive,
  recordCtrlTapKeyDown,
  recordCtrlTapKeyUp,
  resetCtrlLockStateForTest,
  soilCtrlTap,
} from "@/codeblock/ctrlHoverPeek";

describe("double-tap Ctrl sticky exploration mode", () => {
  beforeEach(() => {
    resetCtrlLockStateForTest();
  });

  it("locks on two clean quick Control taps and unlocks cleanly on single tap, double tap, or Escape", () => {
    // Tap 1 at t=1000..1080
    recordCtrlTapKeyDown({ key: "Control", now: 1000, allowLock: true });
    expect(recordCtrlTapKeyUp({ key: "Control", now: 1080, allowLock: true })).toBe("none");
    expect(isCtrlLocked()).toBe(false);

    // Tap 2 at t=1220..1290 (within 380ms window) -> locks ON!
    recordCtrlTapKeyDown({ key: "Control", now: 1220, allowLock: true });
    expect(recordCtrlTapKeyUp({ key: "Control", now: 1290, allowLock: true })).toBe("locked");
    expect(isCtrlLocked()).toBe(true);
    expect(isCtrlNavActive({ ctrlKey: false, metaKey: false })).toBe(true);
    expect(document.documentElement.classList.contains("emde-ctrl-pressed")).toBe(true);
    expect(document.documentElement.classList.contains("emde-ctrl-locked")).toBe(true);

    // Unlock with double-tap Ctrl: tap 1 unlocks, trailing tap 2 inside cooldown does NOT re-lock
    recordCtrlTapKeyDown({ key: "Control", now: 2000, allowLock: true });
    expect(recordCtrlTapKeyUp({ key: "Control", now: 2060, allowLock: true })).toBe("unlocked");
    expect(isCtrlLocked()).toBe(false);
    recordCtrlTapKeyDown({ key: "Control", now: 2180, allowLock: true });
    expect(recordCtrlTapKeyUp({ key: "Control", now: 2230, allowLock: true })).toBe("none");
    expect(isCtrlLocked()).toBe(false);

    // Re-lock after cooldown, then unlock with Escape
    recordCtrlTapKeyDown({ key: "Control", now: 3000, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 3050, allowLock: true });
    recordCtrlTapKeyDown({ key: "Control", now: 3180, allowLock: true });
    expect(recordCtrlTapKeyUp({ key: "Control", now: 3230, allowLock: true })).toBe("locked");
    expect(isCtrlLocked()).toBe(true);

    recordCtrlTapKeyDown({ key: "Escape", now: 3500, allowLock: true });
    expect(isCtrlLocked()).toBe(false);
    expect(document.documentElement.classList.contains("emde-ctrl-pressed")).toBe(false);
  });

  it("never triggers accidentally on Ctrl+C / Ctrl+V chords, long holds, or mouse clicks", () => {
    // Ctrl+C followed immediately by Ctrl+V
    recordCtrlTapKeyDown({ key: "Control", now: 1000, allowLock: true });
    recordCtrlTapKeyDown({ key: "c", now: 1040, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 1090, allowLock: true });
    recordCtrlTapKeyDown({ key: "Control", now: 1180, allowLock: true });
    recordCtrlTapKeyDown({ key: "v", now: 1210, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 1260, allowLock: true });
    expect(isCtrlLocked()).toBe(false);

    // Long hold (> 300ms) followed by quick tap
    recordCtrlTapKeyDown({ key: "Control", now: 2000, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 2450, allowLock: true });
    recordCtrlTapKeyDown({ key: "Control", now: 2550, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 2610, allowLock: true });
    expect(isCtrlLocked()).toBe(false);

    // Clean tap + mouse click (soils tap) + clean tap
    recordCtrlTapKeyDown({ key: "Control", now: 4000, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 4050, allowLock: true });
    soilCtrlTap();
    recordCtrlTapKeyDown({ key: "Control", now: 4160, allowLock: true });
    recordCtrlTapKeyUp({ key: "Control", now: 4210, allowLock: true });
    expect(isCtrlLocked()).toBe(false);
  });
});
