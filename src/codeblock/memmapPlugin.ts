import React from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { bridge } from "@/services/bridge";
import type { MemMapResult } from "@/types/emde";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import {
  MemMapViewer,
  type MemMapAddrTarget,
  type MemMapAnchorRect,
} from "@/viewer/memmap/MemMapViewer";
import {
  buildNumericLiteralPeek,
  closeUnpinnedFloatingBitCalculator,
  formatNumberRadices,
  openFloatingBitCalculator,
  type ParsedNumber,
} from "./engineeringDashboard";
import {
  ensureCtrlHoverGlobalTracking,
  hideCtrlHoverPeek,
  isCtrlNavActive,
  requestCtrlHoverPeek,
  scheduleHideCtrlHoverPeek,
} from "./ctrlHoverPeek";
import type { InteractiveCodeBlockSpec, InteractiveViewerContext } from "./codeBlockPlugins";

function buildParsedNumberForAddr(target: MemMapAddrTarget): ParsedNumber {
  const val = BigInt(Math.max(0, Math.trunc(target.addressValue)));
  const preferredBitWidth = val > 0xffff_ffffn ? 64 : 32;
  const preferredHexDigits = preferredBitWidth / 4;
  const radices = formatNumberRadices(val, {
    preferredBitWidth,
    preferredHexDigits,
  });
  return {
    raw: target.addressHex,
    inputBase: "HEX",
    value: val,
    preferredBitWidth,
    preferredHexDigits,
    ...radices,
    scientific: null,
  };
}

function mountMemMapBlockViewer(ctx: InteractiveViewerContext) {
  ensureCtrlHoverGlobalTracking();
  ctx.previewContainer.textContent = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-memmap-plugin-host";
  ctx.previewContainer.appendChild(hostEl);
  const root: Root = createRoot(hostEl);
  let destroyed = false;
  let swapped = false;
  let ownsPeek = false;

  const handleAddrCtrlHover = (target: MemMapAddrTarget, rect: MemMapAnchorRect) => {
    ownsPeek = true;
    const parsed = buildParsedNumberForAddr(target);
    requestCtrlHoverPeek({
      cacheKey: `memmap:${target.addressHex}:${target.label}`,
      anchorRect: rect,
      fetchPeek: async () => ({
        ...buildNumericLiteralPeek(parsed),
        scopeLabel: target.label,
        metaRight: `${parsed.preferredBitWidth}-bit Addr`,
      }),
    });
  };

  const handleAddrCtrlLeave = (preserve: boolean) => {
    if (!ownsPeek) return;
    if (preserve) {
      scheduleHideCtrlHoverPeek();
    } else {
      ownsPeek = false;
      hideCtrlHoverPeek();
    }
  };

  const handleAddrCtrlClick = (
    target: MemMapAddrTarget,
    rect: MemMapAnchorRect,
    pointer: { x: number; y: number }
  ) => {
    ownsPeek = false;
    hideCtrlHoverPeek();
    const parsed = buildParsedNumberForAddr(target);
    openFloatingBitCalculator({
      parsed,
      anchorBox: rect,
      pointer,
      initialPinned: true,
    });
  };

  const revealPreview = (el: React.ReactElement) => {
    if (destroyed || !ctx.isStillActive()) return;
    const liveFromHeight =
      !swapped && ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
    if (!swapped && ctx.animate) {
      flushSync(() => {
        root.render(el);
      });
    } else {
      root.render(el);
    }
    if (!swapped) {
      swapped = true;
      ctx.cmContainer.style.display = "none";
      ctx.previewContainer.style.display = "block";
      if (ctx.animate && liveFromHeight > 0) {
        animateHeightTransition(ctx.bodyEl, liveFromHeight);
        replayViewFadeIn(ctx.previewContainer);
      }
      ctx.onHeightChange(ctx.previewContainer.getBoundingClientRect().height);
    }
  };

  // On initial non-animated mount, hide raw source immediately; during 源码 -> 预览 toggle,
  // keep source visible until Rust parsing finishes so there is zero loading-flash jitter.
  if (!ctx.animate) {
    ctx.cmContainer.style.display = "none";
    ctx.previewContainer.style.display = "block";
    swapped = true;
  }

  void bridge
    .analyzeMemmapBlock(ctx.code)
    .then((res: MemMapResult) => {
      if (destroyed || !ctx.isStillActive()) return;
      revealPreview(
        React.createElement(MemMapViewer, {
          result: res,
          onDoubleClickToSource: ctx.isReadOnly ? undefined : ctx.onDoubleClickToSource,
          onAddrCtrlHover: handleAddrCtrlHover,
          onAddrCtrlLeave: handleAddrCtrlLeave,
          onAddrCtrlClick: handleAddrCtrlClick,
          isCtrlPressed: isCtrlNavActive,
        })
      );
    })
    .catch((err) => {
      if (destroyed || !ctx.isStillActive()) return;
      revealPreview(
        React.createElement(
          "div",
          { className: "emde-mm-root" },
          React.createElement(
            "div",
            { className: "emde-mm-diag is-error" },
            `内存分区解析失败：${err instanceof Error ? err.message : String(err)}`
          )
        )
      );
    });

  return {
    handlesVisibilitySwap: true,
    onThemeChange: () => {},
    destroy: () => {
      destroyed = true;
      if (ownsPeek) {
        ownsPeek = false;
        hideCtrlHoverPeek();
      }
      closeUnpinnedFloatingBitCalculator();
      root.unmount();
      hostEl.remove();
    },
  };
}

export const memmapPlugin: InteractiveCodeBlockSpec = {
  id: "memmap",
  languages: ["memmap"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: false,
  supportsExtract: false,
  supportsDarkAdapt: false,
  mountViewer: mountMemMapBlockViewer,
  slashItem: {
    id: "memmap",
    label: "内存分区图 (Flash / RAM)",
    keywords: ["memmap", "memory", "flash", "ram", "partition", "neicun", "fenqu"],
    hint: "memmap",
    iconKind: "memmap",
  },
  insertItem: {
    kind: "memmap",
    label: "Flash / RAM 内存分区图",
  },
  langPresets: [{ info: "memmap" }],
  defaultTemplate: {
    language: "memmap",
    info: "memmap",
    live: false,
    code: `bank: Flash
origin: 0x08000000
total: 512K
regions:
  - { name: "Bootloader", offset: 0x00000, size: 32K, used: 24K, access: "RX" }
  - { name: "App_A",      offset: 0x08000, size: 224K, used: 184K, access: "RX" }
  - { name: "App_B",      offset: 0x40000, size: 224K, access: "RX" }
  - { name: "Param",      offset: 0x78000, size: 32K, access: "RW" }`,
  },
};
