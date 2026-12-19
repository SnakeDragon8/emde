import { afterEach, expect, it, vi } from "vitest";
import {
  buildNumericLiteralPeek, closeUnpinnedFloatingBitCalculator, openFloatingBitCalculator,
  parseNumericLiteral,
} from "@/codeblock/engineeringDashboard";
import { hideCtrlHoverPeek, requestCtrlHoverPeek, syncCtrlPressedClass } from "@/codeblock/ctrlHoverPeek";
import { canShowPeek } from "@/utils/overlayBus";
import { disposeAllPinnedPopovers, setActiveTabPopoverKey } from "@/utils/tabPopoverStore";

const anchorBox = { left: 40, right: 90, top: 60, bottom: 80 };
const parsed = parseNumericLiteral("2100U")!;
const open = (initialPinned = false) =>
  openFloatingBitCalculator({ parsed, anchorBox, pointer: null, initialPinned });
const peek = () => document.querySelector(".emde-ctrl-peek");
const request = (cacheKey: string, fetchPeek = async () => buildNumericLiteralPeek(parsed)) =>
  requestCtrlHoverPeek({ cacheKey, anchorRect: anchorBox, fetchPeek });

afterEach(() => {
  hideCtrlHoverPeek();
  closeUnpinnedFloatingBitCalculator();
  disposeAllPinnedPopovers();
  setActiveTabPopoverKey("");
  syncCtrlPressedClass(false);
  vi.useRealTimers();
});

it("invalidates delayed IPC even when the dashboard closes before its reply", async () => {
  vi.useFakeTimers();
  syncCtrlPressedClass(true);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const fetch = vi.fn(async () => { await pending; return buildNumericLiteralPeek(parsed); });
  request("delayed", fetch);
  await vi.advanceTimersByTimeAsync(300);
  expect(fetch).toHaveBeenCalledOnce();
  open();
  request("blocked", fetch);
  closeUnpinnedFloatingBitCalculator();
  release();
  await vi.advanceTimersByTimeAsync(300);
  expect(fetch).toHaveBeenCalledOnce();
  expect(peek()).toBeNull();
  request("normal");
  await vi.advanceTimersByTimeAsync(300);
  expect(peek()).toBeTruthy();
  open();
  expect(peek()).toBeNull();
});

it("only visible pinned dashboards suppress previews across tab switches", async () => {
  vi.useFakeTimers();
  setActiveTabPopoverKey("a");
  open(true);
  expect(canShowPeek()).toBe(false);
  setActiveTabPopoverKey("b");
  expect(canShowPeek()).toBe(true);
  syncCtrlPressedClass(true);
  request("other-tab");
  await vi.advanceTimersByTimeAsync(300);
  expect(peek()).toBeTruthy();
  setActiveTabPopoverKey("a");
  expect(peek()).toBeNull();
  expect(canShowPeek()).toBe(false);
  document.querySelector<HTMLButtonElement>(".emde-pin-btn")!.click();
  expect(canShowPeek()).toBe(true);
});

it.each(["0x01", "0x0001", "0x00000001"])("keeps grid and row identity for %s", raw => {
  const number = parseNumericLiteral(raw)!;
  openFloatingBitCalculator({ parsed: number, anchorBox, pointer: null });
  const cells = [...document.querySelectorAll<HTMLButtonElement>(".emde-bit-cell")];
  const dec = document.querySelector(".emde-nh-val.kind-dec")!;
  const bit = (n: number) => cells[number.bitWidth - n - 1];
  bit(6).click();
  expect(dec.textContent).toBe("65");
  expect(document.querySelector(".emde-nh-val.kind-ascii")?.textContent).toBe("'A'");
  for (let i = 0; i < 31; i++) bit(6).click();
  expect(dec.textContent).toBe("1");
  expect(document.querySelector(".emde-nh-val.kind-ascii")).toBeNull();
  bit(number.bitWidth - 1).click();
  expect(dec.textContent).toBe(String(2 ** (number.bitWidth - 1) + 1));
  if (number.bitWidth === 32) {
    expect(document.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("-2147483647");
  }
  document.querySelector<HTMLButtonElement>(".emde-nh-reset-btn")!.click();
  expect(dec.textContent).toBe("1");
  expect(cells.every(cell => cell.isConnected)).toBe(true);
  expect(document.querySelector(".emde-nh-val.kind-dec")).toBe(dec);
});
