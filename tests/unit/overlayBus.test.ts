import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTopBlockingOverlayId,
  hasBlockingOverlay,
  registerBlockingOverlay,
} from "@/utils/overlayBus";

describe("overlayBus LIFO Escape stack", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    expect(hasBlockingOverlay()).toBe(false);
    expect(getTopBlockingOverlayId()).toBeNull();
  });

  function dispatchEscape(init?: KeyboardEventInit): KeyboardEvent {
    const ev = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      ...init,
    });
    window.dispatchEvent(ev);
    return ev;
  }

  it("dismisses strictly the top-most overlay in LIFO order", () => {
    let releaseA: () => void = () => {};
    let releaseB: () => void = () => {};
    const onEscapeA = vi.fn(() => releaseA());
    const onEscapeB = vi.fn(() => releaseB());

    releaseA = registerBlockingOverlay("find-bar", { onEscape: onEscapeA });
    cleanups.push(releaseA);
    releaseB = registerBlockingOverlay("context-menu", { onEscape: onEscapeB });
    cleanups.push(releaseB);

    expect(hasBlockingOverlay()).toBe(true);
    expect(getTopBlockingOverlayId()).toBe("context-menu");

    const ev1 = dispatchEscape();
    expect(ev1.defaultPrevented).toBe(true);
    expect(onEscapeB).toHaveBeenCalledTimes(1);
    expect(onEscapeA).toHaveBeenCalledTimes(0);
    expect(getTopBlockingOverlayId()).toBe("find-bar");

    const ev2 = dispatchEscape();
    expect(ev2.defaultPrevented).toBe(true);
    expect(onEscapeA).toHaveBeenCalledTimes(1);
    expect(hasBlockingOverlay()).toBe(false);
  });

  it("keeps duplicate overlay IDs isolated via unique tokens", () => {
    const onEscapeFirst = vi.fn();
    const onEscapeSecond = vi.fn();

    const releaseFirst = registerBlockingOverlay("modal", { onEscape: onEscapeFirst });
    cleanups.push(releaseFirst);
    const releaseSecond = registerBlockingOverlay("modal", { onEscape: onEscapeSecond });
    cleanups.push(releaseSecond);

    // Releasing the first instance must NOT evict the second instance
    releaseFirst();
    expect(hasBlockingOverlay()).toBe(true);
    expect(getTopBlockingOverlayId()).toBe("modal");

    dispatchEscape();
    expect(onEscapeSecond).toHaveBeenCalledTimes(1);
    expect(onEscapeFirst).toHaveBeenCalledTimes(0);

    // Calling release twice is an idempotent no-op
    releaseFirst();
    expect(hasBlockingOverlay()).toBe(true);

    releaseSecond();
    expect(hasBlockingOverlay()).toBe(false);
  });

  it("ignores Escape while IME composition is active", () => {
    const onEscape = vi.fn();
    const release = registerBlockingOverlay("command-palette", { onEscape });
    cleanups.push(release);

    const composingEv = dispatchEscape({ isComposing: true });
    expect(composingEv.defaultPrevented).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();

    const ime229Ev = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ime229Ev, "keyCode", { value: 229 });
    window.dispatchEvent(ime229Ev);
    expect(ime229Ev.defaultPrevented).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("does not preventDefault when no blocking overlay is registered", () => {
    const ev = dispatchEscape();
    expect(ev.defaultPrevented).toBe(false);
  });
});
