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
  if (number.bitWidth === 8) {
    expect(document.querySelector(".emde-nh-key.kind-i32")?.textContent).toBe("i8");
    expect(document.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("-127");
  } else if (number.bitWidth === 16) {
    expect(document.querySelector(".emde-nh-key.kind-i32")?.textContent).toBe("i16");
    expect(document.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("-32767");
  } else if (number.bitWidth === 32) {
    expect(document.querySelector(".emde-nh-key.kind-i32")?.textContent).toBe("i32");
    expect(document.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("-2147483647");
  }
  document.querySelector<HTMLButtonElement>(".emde-nh-reset-btn")!.click();
  expect(dec.textContent).toBe("1");
  expect(cells.every(cell => cell.isConnected)).toBe(true);
  expect(document.querySelector(".emde-nh-val.kind-dec")).toBe(dec);
});

it("uses natural signed 8-bit width for -128 in both Ctrl+Hover peek and interactive dashboard", async () => {
  vi.useFakeTimers();
  syncCtrlPressedClass(true);
  const neg128 = parseNumericLiteral("-128")!;
  request("neg-128", async () => buildNumericLiteralPeek(neg128));
  await vi.advanceTimersByTimeAsync(300);

  const card = peek()!;
  expect(card.querySelector(".emde-ctrl-peek-scope-text")?.textContent).toBe("8-bit");
  expect(card.querySelector(".emde-nh-val.kind-hex")?.textContent).toBe("80");
  expect(card.querySelector(".emde-nh-val.kind-dec")?.textContent).toBe("-128");
  expect(card.querySelector(".emde-nh-key.kind-i32")?.textContent).toBe("u8");
  expect(card.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("128");

  openFloatingBitCalculator({ parsed: neg128, anchorBox, pointer: null });
  const cells = [...document.querySelectorAll<HTMLButtonElement>(".emde-bit-cell")];
  expect(cells).toHaveLength(8);
  expect(document.querySelector(".emde-nh-val.kind-dec")?.textContent).toBe("-128");
  expect(document.querySelector(".emde-nh-key.kind-i32")?.textContent).toBe("u8");
  expect(document.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("128");
  // Flip bit 0: -128 (0x80) -> -127 (0x81, u8=129)
  cells[7].click();
  expect(document.querySelector(".emde-nh-val.kind-dec")?.textContent).toBe("-127");
  expect(document.querySelector(".emde-nh-val.kind-i32")?.textContent).toBe("129");
});

it("never renders an orphan dot when scopeLabel is absent and renders compact struct field previews", async () => {
  vi.useFakeTimers();
  syncCtrlPressedClass(true);

  // 1. Missing scopeLabel with metaRight -> dot & meta move cleanly onto the hero row (no empty eyebrow!)
  request("no-scope-struct", async () => ({
    kind: "struct",
    signature: "typedef struct SPD_CountSample_t",
    scopeLabel: null,
    metaRight: "16 B · 3 B pad",
    metaTone: "accent",
    structFields: [
      { offset: "+0x00", typeName: "uint32_t", name: "pulse_cnt" },
      { offset: "+0x0D", typeName: "pad", name: "3 B", isPadding: true },
    ],
    structFieldsOmitted: 2,
  }));
  await vi.advanceTimersByTimeAsync(300);

  const card = peek()!;
  expect(card).toBeTruthy();
  expect(card.querySelector(".emde-ctrl-peek-eyebrow")).toBeNull();
  expect(card.querySelector(".emde-ctrl-peek-hero .emde-ctrl-peek-dot.kind-struct")).toBeTruthy();
  expect(card.querySelector(".emde-ctrl-peek-hero .emde-ctrl-peek-meta")?.textContent).toBe("16 B · 3 B pad");
  const fields = card.querySelector('[data-testid="ctrl-peek-fields"]')!;
  expect(fields).toBeTruthy();
  expect(fields.querySelectorAll(".emde-ctrl-peek-field-row")).toHaveLength(2);
  expect(fields.querySelector(".emde-ctrl-peek-field-row.is-pad .emde-ctrl-peek-field-name")?.textContent).toBe("3 B");
  expect(fields.querySelector(".emde-ctrl-peek-fields-more")?.textContent).toContain("+2 字段");

  // 2. Populated scopeLabel -> eyebrow shows dot + scope text on left and meta on right
  hideCtrlHoverPeek();
  request("scoped-struct", async () => ({
    kind: "struct",
    signature: "typedef struct SPD_CountSample_t",
    scopeLabel: "当前文档",
    metaRight: "16 B · 3 B pad",
    metaTone: "accent",
  }));
  await vi.advanceTimersByTimeAsync(300);
  const scopedCard = peek()!;
  expect(scopedCard.querySelector(".emde-ctrl-peek-eyebrow .emde-ctrl-peek-scope-text")?.textContent).toBe("当前文档");
  expect(scopedCard.querySelector(".emde-ctrl-peek-eyebrow .emde-ctrl-peek-meta")?.textContent).toBe("16 B · 3 B pad");
});

it("supports interactive IEEE 754 f32 bit flipping and reset for decimal floats like 10.00", () => {
  const ten = parseNumericLiteral("10.00")!;
  openFloatingBitCalculator({ parsed: ten, anchorBox, pointer: null });
  const dec = document.querySelector(".emde-nh-val.kind-dec")!;
  const f32 = document.querySelector(".emde-nh-val.kind-f32")!;
  expect(dec.textContent).toBe("10");
  expect(f32.textContent).toBe("41200000");

  // Flip IEEE 754 Sign Bit (bit 31) -> 10.00 becomes -10 (0xC1200000)
  const signCell = document.querySelector<HTMLButtonElement>('.emde-bit-cell[data-bit="31"]')!;
  signCell.click();
  expect(dec.textContent).toBe("-10");
  expect(f32.textContent).toBe("C1200000");

  // Reset restores 10 and 0x41200000
  document.querySelector<HTMLButtonElement>(".emde-nh-reset-btn")!.click();
  expect(dec.textContent).toBe("10");
  expect(f32.textContent).toBe("41200000");
});
