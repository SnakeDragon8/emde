import type {
  F8HighlightEntry,
  MacroEvalResult,
  SymbolLocation,
} from "@/types/emde";
import { EMDE_COPY_DISMISS_MS, EMDE_POPOVER_EXIT_MS } from "@/utils/motion";
import {
  ICON_COPY_12,
  ICON_COPY_13,
  ICON_LOCATE_13,
  ICON_PIN_12,
  copyWithInlineFeedback,
} from "@/utils/icons";
import {
  registerBlockingOverlay,
  registerDashboard,
  notifyPassivePopoverVisible,
  onDismissPassivePopovers,
} from "@/utils/overlayBus";
import {
  getActiveTabPopoverKey,
  registerPinnedPopover,
} from "@/utils/tabPopoverStore";
import {
  NUMERIC_CARD_COPY_OFFSET_X,
  computePointerAlignedLeft,
  type PointerPoint,
} from "@/utils/popoverPosition";
import { renderHighlightedCodeInto } from "@/utils/syntaxHighlight";
import { F8_PALETTE_SIZE } from "./f8Highlight";

import {
  computeIeee754,
  decodeIeee754F32Bits,
  encodeSuperscriptInt,
  formatCleanFloatDecimal,
  formatNumberRadices,
  formatScientificReadout,
  formatSetBitsSummary,
  inferNumericFormatOptions,
  resolveMacroBigInt,
  type AnchorBox,
  type FormatRadixOptions,
  type ParsedNumber,
  type RadixKind,
} from "./numericFormat";
export * from "./numericFormat";

const ICON_HIGHLIGHTER_13 = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>`;

export function populateFormattedValue(vEl: HTMLElement, kind: RadixKind, val: string) {
  vEl.textContent = "";
  if (kind === "hex" || kind === "f32" || kind === "f64") {
    const digs = document.createElement("span");
    digs.className = "emde-nh-digits";
    digs.textContent = val.startsWith("0x") ? val.slice(2) : val;
    vEl.appendChild(digs);
    return;
  }
  if (kind === "bin") {
    const rawBits = val.startsWith("0b") ? val.slice(2) : val;
    const groups = rawBits.split(" ");
    groups.forEach((grp, idx) => {
      if (idx > 0 && idx % 4 === 0 && groups.length > 4) {
        vEl.appendChild(document.createElement("br"));
      } else if (idx > 0) {
        vEl.appendChild(document.createTextNode(" "));
      }
      const sp = document.createElement("span");
      sp.className = "emde-nh-nib";
      sp.textContent = grp;
      vEl.appendChild(sp);
    });
    return;
  }
  vEl.textContent = val;
}

export interface EngineeringDashboardCardOptions {
  parsed: ParsedNumber | null;
  macroEval?: MacroEvalResult | null;
  definition?: SymbolLocation | null;
  extraRows?: Array<{ label: string; value: string }>;
  initialPinned?: boolean;
  initialValueOverride?: bigint | null;
  rawCopyText: string;
  anchorBox: AnchorBox;
  pointer: PointerPoint | null;
  getDocKey?: () => string;
  f8?: {
    term: string;
    getHighlights: () => F8HighlightEntry[];
    onToggle: (term: string, clearOnly: boolean) => void;
  } | null;
  onOpenDefinition?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onPulseCopy?: () => void;
  onCopyDismiss: (cardRect: DOMRect) => void;
  onDetachedToPinned: (dom: HTMLDivElement) => void;
  onClosedByAction: () => void;
}

export interface MountedEngineeringCard {
  dom: HTMLDivElement;
  alignAbove: boolean;
  pointerOffsetX: number;
  isPinned: () => boolean;
  reposition: (box: AnchorBox) => void;
  startClosing: () => void;
  destroy: () => void;
}

/**
 * Unified Engineering Dashboard Card (Numeric Literal Radix + Interactive Bit Inspector & C Macro Expansion):
 * - The ONLY auto-appearing floating surface in EMDE ("Information floats, pure actions stay silent").
 * - Shared identically across CodeBlocks (CodeMirror 6), RightInspector Context Window, and Markdown Prose.
 * - Supports Pin + Drag-to-Pin + Per-Tab Isolation (`tabPopoverStore`), unified `HEX -> DEC -> BIN` order (zero OCT).
 */
export function mountEngineeringDashboardCard(
  opts: EngineeringDashboardCardOptions
): MountedEngineeringCard {
  const { parsed, macroEval, definition, anchorBox, pointer } = opts;
  const isMacro = Boolean(macroEval);
  let isPinned = false;
  let unregisterPinned: (() => void) | null = null;
  let activeCopyText = parsed ? parsed.raw : opts.rawCopyText;

  const dom = document.createElement("div");
  dom.className = isMacro
    ? "emde-code-popover emde-number-hover is-numeric emde-macro-popover"
    : "emde-code-popover emde-number-hover is-numeric";
  dom.setAttribute("data-testid", "engineering-dashboard");

  const releaseDashboard = registerDashboard(dom);
  const estWidth = 364;
  let clampedLeft = computePointerAlignedLeft({
    pointer,
    fallbackX: (anchorBox.left + anchorBox.right) / 2,
    copyOffsetX: NUMERIC_CARD_COPY_OFFSET_X,
    estWidth,
  });
  dom.style.left = `${clampedLeft}px`;

  const alignAbove = anchorBox.top > 300;
  if (alignAbove) {
    dom.style.bottom = `${Math.round(window.innerHeight - anchorBox.top + 8)}px`;
  } else {
    dom.style.top = `${Math.round(anchorBox.bottom + 8)}px`;
  }

  dom.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  });

  // === Top Bar: `[复制] (| [F8]) (| [查看定义]) ... [重置] [32-bit/MACRO] [Pin]` ===
  const bar = document.createElement("div");
  bar.className = "emde-code-popover-bar";

  const actions = document.createElement("div");
  actions.className = "emde-code-popover-actions";

  const triggerCopyDismiss = () => {
    if (isPinned) return;
    opts.onPulseCopy?.();
    opts.onCopyDismiss(dom.getBoundingClientRect());
  };

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "emde-bubble-btn";
  copyBtn.innerHTML = ICON_COPY_13;
  copyBtn.title = "复制";
  copyBtn.setAttribute("aria-label", "复制");
  copyBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    copyWithInlineFeedback(activeCopyText, copyBtn, copyBtn, 13);
    triggerCopyDismiss();
  });
  actions.appendChild(copyBtn);

  if (opts.f8) {
    const f8Cfg = opts.f8;
    const sep = document.createElement("span");
    sep.className = "emde-bubble-sep";
    actions.appendChild(sep);

    const hlBtn = document.createElement("button");
    hlBtn.type = "button";
    hlBtn.innerHTML = ICON_HIGHLIGHTER_13;
    hlBtn.title = "F8 高亮";
    hlBtn.setAttribute("aria-label", "F8 高亮");

    const syncF8BtnVisual = (colorIdx: number | null) => {
      hlBtn.className = "emde-bubble-btn";
      if (colorIdx !== null) {
        hlBtn.classList.add("is-f8-active", `emde-f8-color-${colorIdx % F8_PALETTE_SIZE}`);
      }
    };

    const initialEntry = f8Cfg.getHighlights().find((h) => h.term === f8Cfg.term);
    let curColorIdx: number | null = initialEntry ? initialEntry.colorIndex : null;
    syncF8BtnVisual(curColorIdx);

    hlBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (curColorIdx === null) {
        const used = new Set(f8Cfg.getHighlights().map((h) => h.colorIndex));
        let nextC = 0;
        for (let c = 0; c < F8_PALETTE_SIZE; c++) {
          if (!used.has(c)) {
            nextC = c;
            break;
          }
        }
        curColorIdx = nextC;
      } else {
        curColorIdx = (curColorIdx + 1) % F8_PALETTE_SIZE;
      }
      f8Cfg.onToggle(f8Cfg.term, false);
      syncF8BtnVisual(curColorIdx);
    });

    hlBtn.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      curColorIdx = null;
      f8Cfg.onToggle(f8Cfg.term, true);
      syncF8BtnVisual(null);
    });

    actions.appendChild(hlBtn);
  }

  if (definition && opts.onOpenDefinition) {
    const sep2 = document.createElement("span");
    sep2.className = "emde-bubble-sep";
    actions.appendChild(sep2);

    const locBtn = document.createElement("button");
    locBtn.type = "button";
    locBtn.className = "emde-bubble-btn";
    locBtn.innerHTML = ICON_LOCATE_13;
    locBtn.title = `${definition.relPath}:${definition.startLine}`;
    locBtn.setAttribute("aria-label", "查看定义");
    locBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      opts.onOpenDefinition?.(definition, macroEval ?? null);
      if (!isPinned) opts.onClosedByAction();
    });
    actions.appendChild(locBtn);
  }

  bar.appendChild(actions);

  const barRight = document.createElement("div");
  barRight.className = "emde-code-popover-right";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "emde-nh-reset-btn";
  resetBtn.setAttribute("data-testid", "bit-reset-btn");
  resetBtn.textContent = "重置";
  resetBtn.style.visibility = "hidden";
  barRight.appendChild(resetBtn);

  const meta = document.createElement("span");
  if (isMacro) {
    meta.className = "emde-number-hover-meta kind-macro";
    meta.textContent = "MACRO";
  } else if (parsed?.isFloat) {
    meta.className = "emde-number-hover-meta";
    meta.textContent = "f32 · IEEE 754";
  } else if (parsed) {
    meta.className = "emde-number-hover-meta";
    meta.textContent = `${parsed.bitWidth}-bit`;
  }
  if (meta.textContent) barRight.appendChild(meta);

  let suppressNextPinClick = false;
  const pinBtn = document.createElement("button");
  pinBtn.type = "button";
  pinBtn.className = "emde-bubble-btn emde-pin-btn";
  pinBtn.setAttribute("data-testid", "popover-pin-btn");
  pinBtn.innerHTML = ICON_PIN_12;
  pinBtn.title = "固定";
  pinBtn.setAttribute("aria-label", "固定");

  const disposePinned = () => {
    releaseDashboard();
    unregisterPinned?.();
    unregisterPinned = null;
    dom.remove();
  };

  const setPinned = (next: boolean) => {
    if (isPinned === next) return;
    if (next) {
      isPinned = true;
      const rect = dom.getBoundingClientRect();
      dom.style.bottom = "";
      dom.style.top = `${Math.round(rect.top)}px`;
      dom.style.left = `${Math.round(rect.left)}px`;
      dom.classList.add("is-pinned");
      pinBtn.classList.add("active");
      pinBtn.title = "取消固定";
      pinBtn.setAttribute("aria-label", "取消固定");
      opts.onDetachedToPinned(dom);
      const tabKey = getActiveTabPopoverKey();
      const ownerTabId = tabKey.split("::")[0] || opts.getDocKey?.() || "";
      const reg = registerPinnedPopover(ownerTabId, tabKey, dom, disposePinned);
      unregisterPinned = reg.unregister;
    } else {
      isPinned = false;
      disposePinned();
    }
  };

  const beginDrag = (ev: MouseEvent, fromPinBtn: boolean) => {
    if (ev.button !== 0) return;
    const rect = dom.getBoundingClientRect();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const originLeft = rect.left;
    const originTop = rect.top;
    let moved = false;

    const onMove = (me: MouseEvent) => {
      const dx = me.clientX - startX;
      const dy = me.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      if (!moved) {
        moved = true;
        dom.classList.add("is-dragging");
        if (!isPinned) setPinned(true);
      }
      const w = rect.width || 296;
      const h = rect.height || 160;
      const nextLeft = Math.max(8, Math.min(originLeft + dx, window.innerWidth - w - 8));
      const nextTop = Math.max(44, Math.min(originTop + dy, window.innerHeight - h - 8));
      dom.style.bottom = "";
      dom.style.left = `${Math.round(nextLeft)}px`;
      dom.style.top = `${Math.round(nextTop)}px`;
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (moved) {
        dom.classList.remove("is-dragging");
        if (fromPinBtn) suppressNextPinClick = true;
      }
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  bar.addEventListener("mousedown", (ev) => {
    if (!(ev.target as HTMLElement).closest("button")) {
      beginDrag(ev, false);
    }
  });
  pinBtn.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    beginDrag(ev, true);
  });
  pinBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (suppressNextPinClick) {
      suppressNextPinClick = false;
      return;
    }
    setPinned(!isPinned);
  });
  barRight.appendChild(pinBtn);
  bar.appendChild(barRight);
  dom.appendChild(bar);

  // === Macro / Enum Expansion Strip (only when expression adds information beyond plain DEC) ===
  const macroInitialBigInt = resolveMacroBigInt(macroEval);
  const hasMeaningfulExpansion = Boolean(
    macroEval &&
      macroEval.expanded &&
      macroEval.expanded !== macroEval.name &&
      (macroInitialBigInt === null || macroEval.expanded.trim() !== macroInitialBigInt.toString(10))
  );
  if (macroEval && hasMeaningfulExpansion) {
    const expBtn = document.createElement("button");
    expBtn.type = "button";
    expBtn.className = "emde-nh-macro-strip";

    const expTag = document.createElement("span");
    expTag.className = "emde-nh-macro-tag";
    expTag.textContent = "展开";

    const expCode = document.createElement("code");
    expCode.className = "emde-nh-macro-code";
    renderHighlightedCodeInto(expCode, macroEval.expanded, "c");

    const expCopy = document.createElement("span");
    expCopy.className = "emde-nh-copy";
    expCopy.innerHTML = ICON_COPY_12;

    expBtn.appendChild(expTag);
    expBtn.appendChild(expCode);
    expBtn.appendChild(expCopy);
    expBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      copyWithInlineFeedback(macroEval.expanded, expBtn, expCopy, 12);
      triggerCopyDismiss();
    });
    dom.appendChild(expBtn);
  }

  // === Interactive Numeric Radices & Bit Inspector ===
  const buildRadixRow = (label: string, kind: RadixKind) => {
    let val = "";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `emde-nh-row kind-${kind}`;

    const k = document.createElement("span");
    k.className = `emde-nh-key kind-${kind}`;
    k.textContent = label;

    const v = document.createElement("code");
    v.className = `emde-nh-val kind-${kind}`;

    const icon = document.createElement("span");
    icon.className = "emde-nh-copy";
    icon.innerHTML = ICON_COPY_12;

    btn.appendChild(k);
    btn.appendChild(v);
    btn.appendChild(icon);
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      copyWithInlineFeedback(val, btn, icon, 12);
      triggerCopyDismiss();
    });
    return {
      btn,
      setLabel(nextLabel: string) {
        if (k.textContent !== nextLabel) {
          k.textContent = nextLabel;
        }
      },
      update(next: string) {
        if (next === val) return;
        val = next;
        populateFormattedValue(v, kind, val);
      },
    };
  };

  const mountInteractiveFloat = (initialFloat: ParsedNumber) => {
    const initialBits = BigInt(initialFloat.ieee754!.f32Bits);
    let currentBits = initialBits;
    let hoveredBit: number | null = null;

    const list = document.createElement("div");
    list.className = "emde-number-hover-list";
    dom.appendChild(list);

    const bitWrap = document.createElement("div");
    bitWrap.className = "emde-bit-inspector";
    bitWrap.setAttribute("data-testid", "bit-inspector");

    const bitRowsHost = document.createElement("div");
    bitRowsHost.className = "emde-bit-rows";
    bitWrap.appendChild(bitRowsHost);

    const readout = document.createElement("div");
    readout.className = "emde-bit-readout";
    readout.setAttribute("data-testid", "bit-readout");
    bitWrap.appendChild(readout);
    dom.appendChild(bitWrap);

    const dec = buildRadixRow("DEC", "dec");
    const sci = buildRadixRow("SCI", "sci");
    const f32 = buildRadixRow("f32", "f32");
    const f64 = buildRadixRow("f64", "f64");
    const intHex = buildRadixRow("HEX", "hex");
    list.append(dec.btn, f32.btn, f64.btn);

    const cells: HTMLButtonElement[] = [];

    const activeFloatValue = () =>
      currentBits === initialBits
        ? initialFloat.floatValue ?? 0
        : decodeIeee754F32Bits(Number(currentBits));

    const syncFloatReadout = () => {
      const bits32 = Number(currentBits) >>> 0;
      const s = (bits32 >>> 31) & 1;
      const e = (bits32 >>> 23) & 0xff;
      const m = bits32 & 0x7fffff;
      if (hoveredBit !== null) {
        if (hoveredBit === 31) {
          readout.textContent = `Bit 31 · Sign (S=${s})`;
        } else if (hoveredBit >= 23) {
          readout.textContent = `Bit ${hoveredBit} · Exp[${hoveredBit - 23}]`;
        } else {
          readout.textContent = `Bit ${hoveredBit} · Mantissa[${hoveredBit}]`;
        }
      } else {
        const expLabel =
          e === 0 ? "sub/0" : e === 0xff ? "Inf/NaN" : `2${encodeSuperscriptInt(e - 127)}`;
        const mHex = `0x${m.toString(16).toUpperCase().padStart(6, "0")}`;
        readout.textContent = `S=${s} · E=${e} (${expLabel}) · M=${mHex}`;
      }
    };

    const renderState = () => {
      const val = activeFloatValue();
      const info754 = computeIeee754(val);
      const decStr = formatCleanFloatDecimal(val);
      const sciStr = formatScientificReadout(val, true);
      dec.update(decStr);
      if (sciStr) {
        sci.update(sciStr);
        if (!sci.btn.parentNode) dec.btn.after(sci.btn);
      } else {
        sci.btn.remove();
      }
      f32.update(info754.f32Hex);
      f64.update(info754.f64Hex);
      if (Number.isSafeInteger(val)) {
        intHex.update(formatNumberRadices(BigInt(val)).hex);
        if (!intHex.btn.parentNode) list.append(intHex.btn);
      } else {
        intHex.btn.remove();
      }

      const modified = currentBits !== initialBits;
      resetBtn.style.visibility = modified ? "visible" : "hidden";
      activeCopyText = modified ? decStr : initialFloat.raw;

      cells.forEach((cell, bit) => {
        const one = (currentBits & (1n << BigInt(bit))) !== 0n;
        const digit = one ? "1" : "0";
        if (cell.textContent === digit) return;
        cell.textContent = digit;
        cell.classList.toggle("is-one", one);
        cell.setAttribute("aria-pressed", String(one));
      });
      syncFloatReadout();
    };

    dom.dataset.bits = "32";
    bitRowsHost.addEventListener("mouseleave", () => {
      hoveredBit = null;
      syncFloatReadout();
    });
    for (const [rowHi, rowLo] of [
      [31, 16],
      [15, 0],
    ] as Array<[number, number]>) {
      const rowEl = document.createElement("div");
      rowEl.className = "emde-bit-row";
      for (let nibHi = rowHi; nibHi >= rowLo; nibHi -= 4) {
        const nibLo = Math.max(rowLo, nibHi - 3);
        const nibEl = document.createElement("div");
        nibEl.className = "emde-bit-nibble";

        const rangeLbl = document.createElement("div");
        rangeLbl.className = "emde-bit-nibble-range";
        rangeLbl.textContent = `[${nibHi}:${nibLo}]`;
        nibEl.appendChild(rangeLbl);

        const cellsEl = document.createElement("div");
        cellsEl.className = "emde-bit-cells";
        for (let b = nibHi; b >= nibLo; b--) {
          const cell = document.createElement("button");
          cell.type = "button";
          cell.className = "emde-bit-cell";
          cells[b] = cell;
          cell.setAttribute("aria-label", "Bit " + b);
          cell.setAttribute("data-bit", String(b));
          cell.addEventListener("mouseenter", () => {
            hoveredBit = b;
            syncFloatReadout();
          });
          cell.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            currentBits = currentBits ^ (1n << BigInt(b));
            renderState();
          });
          cellsEl.appendChild(cell);
        }
        nibEl.appendChild(cellsEl);
        rowEl.appendChild(nibEl);
      }
      bitRowsHost.appendChild(rowEl);
    }

    resetBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      currentBits = initialBits;
      hoveredBit = null;
      renderState();
    };

    renderState();
  };

  const mountInteractiveNumeric = (
    initialValue: bigint,
    originalRawCopy: string,
    fmtOpts?: FormatRadixOptions,
    showSciRow = false
  ) => {
    const isNegativeInitial = initialValue < 0n;
    const initRadices = formatNumberRadices(initialValue, fmtOpts);
    const displayBits =
      initRadices.bitWidth <= 8
        ? 8
        : initRadices.bitWidth <= 16
        ? 16
        : initRadices.bitWidth <= 32
        ? 32
        : 0;
    const widthBits = displayBits || 64;
    const origUnsigned =
      initialValue >= 0n ? initialValue : BigInt.asUintN(widthBits, initialValue);
    const lockedFmt: FormatRadixOptions = {
      preferredBitWidth: fmtOpts?.preferredBitWidth ?? (displayBits || undefined),
      preferredHexDigits: fmtOpts?.preferredHexDigits,
      preferredBinBits: fmtOpts?.preferredBinBits,
    };

    let currentValue =
      opts.initialValueOverride !== undefined && opts.initialValueOverride !== null
        ? opts.initialValueOverride
        : initialValue;
    let hoveredBit: number | null = null;

    const list = document.createElement("div");
    list.className = "emde-number-hover-list";
    dom.appendChild(list);

    const bitWrap = document.createElement("div");
    bitWrap.className = "emde-bit-inspector";
    bitWrap.setAttribute("data-testid", "bit-inspector");

    const bitRowsHost = document.createElement("div");
    bitRowsHost.className = "emde-bit-rows";
    bitWrap.appendChild(bitRowsHost);

    const readout = document.createElement("div");
    readout.className = "emde-bit-readout";
    readout.setAttribute("data-testid", "bit-readout");
    bitWrap.appendChild(readout);

    if (displayBits > 0) {
      dom.appendChild(bitWrap);
    }

    const syncReadout = (uVal: bigint) => {
      if (hoveredBit !== null) {
        const mask = 1n << BigInt(hoveredBit);
        const hexMask = `0x${mask.toString(16).toUpperCase()}`;
        readout.textContent = `Bit ${hoveredBit} · ${hexMask}`;
      } else {
        readout.textContent = formatSetBitsSummary(uVal, displayBits);
      }
    };

    const hex = buildRadixRow("HEX", "hex");
    const dec = buildRadixRow("DEC", "dec");
    const sci = buildRadixRow("SCI", "sci");
    const signed = buildRadixRow("i32", "i32");
    const bin = buildRadixRow("BIN", "bin");
    const ascii = buildRadixRow("ASCII", "ascii");
    const extraRowCtrls = (opts.extraRows ?? []).map((er) => {
      const ctrl = buildRadixRow(er.label, "dec");
      ctrl.update(er.value);
      return ctrl;
    });
    list.append(hex.btn, dec.btn, bin.btn);
    const cells: HTMLButtonElement[] = [];
    const unsigned = () =>
      currentValue < 0n ? BigInt.asUintN(widthBits, currentValue) : currentValue;
    const renderState = () => {
      const radices = formatNumberRadices(currentValue, lockedFmt);
      hex.update(radices.hex);
      dec.update(radices.decPrimary);
      bin.update(radices.binGrouped);
      const modified = currentValue !== initialValue;
      for (let i = extraRowCtrls.length - 1; i >= 0; i--) {
        const ctrl = extraRowCtrls[i];
        if (!modified) {
          if (!ctrl.btn.parentNode) dec.btn.after(ctrl.btn);
        } else {
          ctrl.btn.remove();
        }
      }
      const sciStr = showSciRow ? formatScientificReadout(Number(currentValue), false) : null;
      if (sciStr) {
        sci.update(sciStr);
        if (!sci.btn.parentNode) dec.btn.after(sci.btn);
      } else sci.btn.remove();
      if (radices.altIntLabel && radices.altIntValue) {
        signed.setLabel(radices.altIntLabel);
        signed.update(radices.altIntValue);
        if (!signed.btn.parentNode) bin.btn.before(signed.btn);
      } else signed.btn.remove();
      if (radices.ascii) {
        ascii.update(radices.ascii);
        if (!ascii.btn.parentNode) list.append(ascii.btn);
      } else ascii.btn.remove();

      resetBtn.style.visibility = modified ? "visible" : "hidden";
      activeCopyText = modified ? radices.hex : originalRawCopy;
      const value = unsigned();
      cells.forEach((cell, bit) => {
        const one = (value & (1n << BigInt(bit))) !== 0n;
        const digit = one ? "1" : "0";
        if (cell.textContent === digit) return;
        cell.textContent = digit;
        cell.classList.toggle("is-one", one);
        cell.setAttribute("aria-pressed", String(one));
      });
      syncReadout(value);
    };

    // Keep the same pointer targets through flips, reset and pinning.
    if (displayBits) {
      dom.dataset.bits = String(displayBits);
      // Don't flash the summary while crossing the gaps between cells.
      bitRowsHost.addEventListener("mouseleave", () => {
        hoveredBit = null;
        syncReadout(unsigned());
      });
      const rowSlices: Array<[number, number]> =
        displayBits === 32
          ? [
              [31, 16],
              [15, 0],
            ]
          : [[displayBits - 1, 0]];

      for (const [rowHi, rowLo] of rowSlices) {
        const rowEl = document.createElement("div");
        rowEl.className = "emde-bit-row";
        for (let nibHi = rowHi; nibHi >= rowLo; nibHi -= 4) {
          const nibLo = Math.max(rowLo, nibHi - 3);
          const nibEl = document.createElement("div");
          nibEl.className = "emde-bit-nibble";

          const rangeLbl = document.createElement("div");
          rangeLbl.className = "emde-bit-nibble-range";
          rangeLbl.textContent = `[${nibHi}:${nibLo}]`;
          nibEl.appendChild(rangeLbl);

          const cellsEl = document.createElement("div");
          cellsEl.className = "emde-bit-cells";
          for (let b = nibHi; b >= nibLo; b--) {
            const cell = document.createElement("button");
            cell.type = "button";
            cell.className = "emde-bit-cell";
            cells[b] = cell;
            cell.setAttribute("aria-label", "Bit " + b);
            cell.setAttribute("data-bit", String(b));
            cell.addEventListener("mouseenter", () => {
              hoveredBit = b;
              syncReadout(unsigned());
            });
            cell.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const nextU = unsigned() ^ (1n << BigInt(b));
              currentValue =
                nextU === origUnsigned
                  ? initialValue
                  : isNegativeInitial
                  ? BigInt.asIntN(widthBits, nextU)
                  : nextU;
              renderState();
            });
            cellsEl.appendChild(cell);
          }
          nibEl.appendChild(cellsEl);
          rowEl.appendChild(nibEl);
        }
        bitRowsHost.appendChild(rowEl);
      }
    }

    resetBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      currentValue = initialValue;
      hoveredBit = null;
      renderState();
    };

    renderState();
  };

  if (parsed?.isFloat && parsed.ieee754) {
    mountInteractiveFloat(parsed);
  } else if (parsed) {
    mountInteractiveNumeric(
      parsed.value,
      parsed.raw,
      {
        preferredBitWidth: parsed.preferredBitWidth,
        preferredHexDigits: parsed.preferredHexDigits,
        preferredBinBits: parsed.preferredBinBits,
      },
      Boolean(parsed.scientific)
    );
  } else if (macroEval && macroInitialBigInt !== null) {
    mountInteractiveNumeric(
      macroInitialBigInt,
      opts.rawCopyText,
      inferNumericFormatOptions(macroEval.rawBody)
    );
  }

  document.body.appendChild(dom);
  const measuredW = Math.max(296, dom.getBoundingClientRect().width);
  clampedLeft = computePointerAlignedLeft({
    pointer,
    fallbackX: (anchorBox.left + anchorBox.right) / 2,
    copyOffsetX: NUMERIC_CARD_COPY_OFFSET_X,
    estWidth: measuredW,
  });
  dom.style.left = `${clampedLeft}px`;
  const pointerOffsetX = clampedLeft - anchorBox.left;

  if (opts.initialPinned) {
    setPinned(true);
  }

  return {
    dom,
    alignAbove,
    pointerOffsetX,
    isPinned: () => isPinned,
    reposition(box: AnchorBox) {
      if (isPinned) return;
      const cardW = dom.getBoundingClientRect().width || 296;
      const nextLeft = Math.max(8, Math.min(box.left + pointerOffsetX, window.innerWidth - cardW - 8));
      dom.style.left = `${Math.round(nextLeft)}px`;
      if (alignAbove && box.top > 60) {
        dom.style.top = "";
        dom.style.bottom = `${Math.round(window.innerHeight - box.top + 8)}px`;
      } else {
        dom.style.bottom = "";
        dom.style.top = `${Math.round(box.bottom + 8)}px`;
      }
    },
    startClosing() {
      dom.classList.add("is-closing");
    },
    destroy() {
      if (!isPinned) {
        releaseDashboard();
        dom.remove();
      }
    },
  };
}

export interface FloatingBitCalculatorOptions {
  parsed: ParsedNumber | null;
  macroEval?: MacroEvalResult | null;
  definition?: SymbolLocation | null;
  extraRows?: Array<{ label: string; value: string }>;
  initialPinned?: boolean;
  initialValueOverride?: bigint | null;
  rawCopyText?: string;
  anchorBox: AnchorBox;
  pointer: PointerPoint | null;
  getDocKey?: () => string;
  scrollContainer?: Element | null;
  getAnchorBox?: () => AnchorBox | null;
  onEscapeClose?: () => void;
  onOpenDefinition?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onPulseCopy?: () => void;
}

let activeUnpinnedCalculatorCleanup: (() => void) | null = null;

export function closeUnpinnedFloatingBitCalculator(): void {
  const fn = activeUnpinnedCalculatorCleanup;
  activeUnpinnedCalculatorCleanup = null;
  fn?.();
}

/**
 * Explicitly launches the interactive Engineering Bit/Radix Calculator (`HEX / DEC / BIN` +
 * clickable `0`/`1` bit grid + `重置` + Pin/Drag + per-tab isolation).
 * Shared by explicit calculator actions and settled number/macro targets in source files.
 */
export function openFloatingBitCalculator(opts: FloatingBitCalculatorOptions): void {
  if (!opts.parsed && !opts.macroEval) return;

  if (!opts.initialPinned) {
    closeUnpinnedFloatingBitCalculator();
  }

  let closed = false;
  let armed = false;
  let dismissTimer: number | null = null;
  let exitTimer: number | null = null;
  let armRaf: number | null = null;
  let card: MountedEngineeringCard | null = null;

  const sc = opts.scrollContainer ?? null;
  const startScrollTop = sc ? sc.scrollTop : 0;
  const startScrollLeft = sc ? sc.scrollLeft : 0;

  const clearTimers = () => {
    if (armRaf !== null) {
      cancelAnimationFrame(armRaf);
      armRaf = null;
    }
    if (dismissTimer !== null) {
      window.clearTimeout(dismissTimer);
      dismissTimer = null;
    }
    if (exitTimer !== null) {
      window.clearTimeout(exitTimer);
      exitTimer = null;
    }
  };

  let detachListeners = () => {};

  const cleanup = (destroyCard = true) => {
    if (closed) return;
    closed = true;
    clearTimers();
    detachListeners();
    if (activeUnpinnedCalculatorCleanup === cleanup) {
      activeUnpinnedCalculatorCleanup = null;
    }
    if (destroyCard && card) {
      card.destroy();
    }
    card = null;
    if (!opts.initialPinned) {
      notifyPassivePopoverVisible(false);
    }
  };

  const isBoxVisible = (box: AnchorBox): boolean => {
    const sr = sc?.getBoundingClientRect();
    const visTop = sr ? Math.max(sr.top, 42) : 42;
    const visBottom = sr ? Math.min(sr.bottom, window.innerHeight - 28) : window.innerHeight - 28;
    const visLeft = sr ? sr.left : 0;
    const visRight = sr ? sr.right : window.innerWidth;
    return (
      box.bottom > visTop + 4 &&
      box.top < visBottom - 4 &&
      box.right > visLeft + 2 &&
      box.left < visRight - 2
    );
  };

  card = mountEngineeringDashboardCard({
    parsed: opts.parsed,
    macroEval: opts.macroEval ?? null,
    definition: opts.definition ?? null,
    extraRows: opts.extraRows,
    initialPinned: opts.initialPinned,
    initialValueOverride: opts.initialValueOverride,
    rawCopyText: opts.rawCopyText ?? opts.parsed?.raw ?? opts.macroEval?.name ?? "",
    anchorBox: opts.anchorBox,
    pointer: opts.pointer,
    getDocKey: opts.getDocKey,
    onOpenDefinition: opts.onOpenDefinition,
    onPulseCopy: opts.onPulseCopy,
    onCopyDismiss: () => {
      if (closed || !card || card.isPinned()) return;
      if (dismissTimer !== null) window.clearTimeout(dismissTimer);
      if (exitTimer !== null) window.clearTimeout(exitTimer);
      dismissTimer = window.setTimeout(() => {
        dismissTimer = null;
        if (closed || !card || card.isPinned()) return;
        card.startClosing();
        exitTimer = window.setTimeout(() => {
          exitTimer = null;
          if (!closed && card && !card.isPinned()) {
            cleanup(true);
          }
        }, EMDE_POPOVER_EXIT_MS);
      }, EMDE_COPY_DISMISS_MS);
    },
    onDetachedToPinned: () => {
      cleanup(false);
    },
    onClosedByAction: () => {
      cleanup(true);
    },
  });

  if (opts.initialPinned || card.isPinned()) {
    closed = true;
    card = null;
    return;
  }

  const onOutsideMouseDown = (ev: MouseEvent) => {
    if (!armed || closed || !card || card.isPinned()) return;
    const t = ev.target as Node | null;
    if (t && card.dom.contains(t)) return;
    cleanup(true);
  };

  const onScrollOrResize = () => {
    if (closed || !card || card.isPinned()) return;
    let nextBox: AnchorBox | null = opts.getAnchorBox ? opts.getAnchorBox() : null;
    if (!nextBox && sc) {
      const dy = sc.scrollTop - startScrollTop;
      const dx = sc.scrollLeft - startScrollLeft;
      nextBox = {
        left: opts.anchorBox.left - dx,
        right: opts.anchorBox.right - dx,
        top: opts.anchorBox.top - dy,
        bottom: opts.anchorBox.bottom - dy,
      };
    }
    if (!nextBox) return;
    if (!isBoxVisible(nextBox)) {
      cleanup(true);
      return;
    }
    card.reposition(nextBox);
  };

  const releaseOverlay = registerBlockingOverlay("floating-bit-calc", {
    onEscape: () => {
      cleanup(true);
      opts.onEscapeClose?.();
    },
  });

  const unsubscribeBus = onDismissPassivePopovers(() => {
    if (!closed && card && !card.isPinned()) {
      cleanup(true);
    }
  });

  window.addEventListener("mousedown", onOutsideMouseDown, true);
  sc?.addEventListener("scroll", onScrollOrResize, { passive: true });
  window.addEventListener("resize", onScrollOrResize, { passive: true });

  detachListeners = () => {
    releaseOverlay();
    unsubscribeBus();
    window.removeEventListener("mousedown", onOutsideMouseDown, true);
    sc?.removeEventListener("scroll", onScrollOrResize);
    window.removeEventListener("resize", onScrollOrResize);
  };

  armRaf = requestAnimationFrame(() => {
    armRaf = null;
    armed = true;
  });

  activeUnpinnedCalculatorCleanup = cleanup;
  notifyPassivePopoverVisible(true);
}
