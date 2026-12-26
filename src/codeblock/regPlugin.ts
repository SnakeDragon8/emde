import React from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { RegBlockResult, RegDiffResult, ThemeMode } from "@/types/emde";
import { bridge } from "@/services/bridge";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import {
  RegViewer,
  type RegAnchorRect,
  type RegNumericTarget,
} from "@/viewer/reg/RegViewer";
import { RegDiffViewer } from "@/viewer/reg/RegDiffViewer";
import { rewriteRegBlockValue } from "@/viewer/reg/regRewrite";
import {
  buildNumericLiteralPeek,
  formatNumberRadices,
  formatScientificReadout,
  openFloatingBitCalculator,
  type ParsedNumber,
} from "./engineeringDashboard";
import {
  ensureCtrlHoverGlobalTracking,
  hideCtrlHoverPeek,
  requestCtrlHoverPeek,
  scheduleHideCtrlHoverPeek,
} from "./ctrlHoverPeek";
import type { InteractiveCodeBlockSpec, InteractiveViewerContext } from "./codeBlockPlugins";

function buildParsedNumberForRegTarget(target: RegNumericTarget): ParsedNumber {
  const val = BigInt(target.value >>> 0);
  const preferredBitWidth = target.bitWidth <= 8 ? 8 : target.bitWidth <= 16 ? 16 : 32;
  const preferredHexDigits = Math.ceil(preferredBitWidth / 4);
  const radices = formatNumberRadices(val, { preferredBitWidth, preferredHexDigits });
  const absNum = Number(val);
  return {
    raw: target.hexText,
    inputBase: "HEX",
    value: val,
    preferredBitWidth,
    preferredHexDigits,
    ...radices,
    scientific:
      Number.isFinite(absNum) && absNum >= 1000 ? formatScientificReadout(absNum, false) : null,
  };
}

async function openSvdInspectorForQuery(
  ctx: InteractiveViewerContext,
  query: string,
  autoOpen = true
): Promise<void> {
  try {
    const [hit, chips] = await Promise.all([
      bridge.lookupSvdRegister(query),
      bridge.listSvdChips(),
    ]);
    if (!hit && chips.length === 0) return;
    ctx.onSelectInspector?.({
      kind: "svd",
      peripheral: hit?.peripheral ?? query.split(/->|\./)[0] ?? query,
      register: hit?.register.name,
      address: hit?.addressHex,
      resetValue: hit?.resetHex,
      autoOpen,
      hit,
      chips,
      onSelectRegister: (nextQuery) => {
        void openSvdInspectorForQuery(ctx, nextQuery, true);
      },
      onSelectChip: (chipId) => {
        void bridge.setActiveSvdChip(chipId).then(() => openSvdInspectorForQuery(ctx, query, true));
      },
    });
  } catch {
    // ignore transient lookup failure
  }
}

function mountRegBlockViewer(ctx: InteractiveViewerContext) {
  ensureCtrlHoverGlobalTracking();
  ctx.previewContainer.innerHTML = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-reg-plugin-host";
  ctx.previewContainer.appendChild(hostEl);

  const root: Root = createRoot(hostEl);
  let destroyed = false;
  let swapped = false;
  let currentTheme = ctx.theme;
  let currentResult: RegBlockResult | null = null;
  let ownsPeek = false;

  const handleCtrlHoverValue = (target: RegNumericTarget, rect: RegAnchorRect) => {
    ownsPeek = true;
    const parsed = buildParsedNumberForRegTarget(target);
    const cacheKey = `reg:${target.label}:${target.value}:${target.bitWidth}`;
    requestCtrlHoverPeek({
      cacheKey,
      anchorRect: rect,
      fetchPeek: async () => ({
        ...buildNumericLiteralPeek(parsed),
        scopeLabel: target.label,
        metaRight: target.metaRight ?? `${parsed.preferredBitWidth}-bit`,
      }),
    });
  };

  const handleCtrlLeaveValue = (preserve: boolean) => {
    if (!ownsPeek) return;
    if (preserve) {
      scheduleHideCtrlHoverPeek();
    } else {
      ownsPeek = false;
      hideCtrlHoverPeek();
    }
  };

  const handleCtrlClickValue = (
    target: RegNumericTarget,
    rect: RegAnchorRect,
    pointer: { x: number; y: number }
  ) => {
    ownsPeek = false;
    hideCtrlHoverPeek();
    const parsed = buildParsedNumberForRegTarget(target);
    openFloatingBitCalculator({
      parsed,
      anchorBox: rect,
      pointer,
      initialPinned: true,
    });
  };

  const revealPreview = (el: React.ReactElement, syncFlush = ctx.animate) => {
    if (destroyed || !ctx.isStillActive()) return;
    const liveFromHeight =
      !swapped && ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
    if (syncFlush && !swapped && ctx.animate) {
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
    }
  };

  const renderRegElement = (result: RegBlockResult) =>
    React.createElement(RegViewer, {
      result,
      theme: currentTheme,
      readOnly: ctx.isReadOnly,
      onWriteRegisterValue: ctx.isReadOnly
        ? undefined
        : (query, nextVal, sizeBits) => {
            const updated = rewriteRegBlockValue(ctx.code, query, nextVal, sizeBits);
            ctx.onReplaceCode?.(updated);
          },
      onInspectRegister: (query) => {
        void openSvdInspectorForQuery(ctx, query, true);
      },
      onCtrlHoverValue: handleCtrlHoverValue,
      onCtrlLeaveValue: handleCtrlLeaveValue,
      onCtrlClickValue: handleCtrlClickValue,
    });

  // On initial non-animated mount, hide raw source immediately; during 源码 -> 预览 toggle,
  // keep source visible until Rust decoding finishes so there is zero loading-flash jitter.
  if (!ctx.animate) {
    ctx.cmContainer.style.display = "none";
    ctx.previewContainer.style.display = "block";
    swapped = true;
  }

  void bridge
    .analyzeRegBlock(ctx.code)
    .then((result: RegBlockResult) => {
      currentResult = result;
      revealPreview(renderRegElement(result), ctx.animate);
    })
    .catch((err) => {
      revealPreview(
        React.createElement(
          "div",
          { className: "emde-hex-empty" },
          `寄存器解码失败：${err instanceof Error ? err.message : String(err)}`
        ),
        ctx.animate
      );
    });

  return {
    handlesVisibilitySwap: true,
    onThemeChange: (nextTheme: ThemeMode) => {
      if (destroyed || nextTheme === currentTheme) return;
      currentTheme = nextTheme;
      if (currentResult) {
        revealPreview(renderRegElement(currentResult), false);
      }
    },
    destroy: () => {
      destroyed = true;
      if (ownsPeek) {
        ownsPeek = false;
        hideCtrlHoverPeek();
      }
      queueMicrotask(() => root.unmount());
    },
  };
}

function mountRegDiffBlockViewer(ctx: InteractiveViewerContext) {
  ctx.previewContainer.innerHTML = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-reg-plugin-host";
  ctx.previewContainer.appendChild(hostEl);

  const root: Root = createRoot(hostEl);
  let destroyed = false;
  let swapped = false;
  let currentTheme = ctx.theme;
  let currentDiff: RegDiffResult | null = null;

  const revealPreview = (el: React.ReactElement, syncFlush = ctx.animate) => {
    if (destroyed || !ctx.isStillActive()) return;
    const liveFromHeight =
      !swapped && ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
    if (syncFlush && !swapped && ctx.animate) {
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
    }
  };

  const renderRegDiffElement = (diff: RegDiffResult) =>
    React.createElement(RegDiffViewer, {
      diff,
      theme: currentTheme,
      onInspectRegister: (query) => {
        void openSvdInspectorForQuery(ctx, query, true);
      },
    });

  if (!ctx.animate) {
    ctx.cmContainer.style.display = "none";
    ctx.previewContainer.style.display = "block";
    swapped = true;
  }

  void bridge
    .analyzeRegDiff(ctx.code)
    .then((diff: RegDiffResult) => {
      currentDiff = diff;
      revealPreview(renderRegDiffElement(diff), ctx.animate);
    })
    .catch((err) => {
      revealPreview(
        React.createElement(
          "div",
          { className: "emde-hex-empty" },
          `寄存器对比失败：${err instanceof Error ? err.message : String(err)}`
        ),
        ctx.animate
      );
    });

  return {
    handlesVisibilitySwap: true,
    onThemeChange: (nextTheme: ThemeMode) => {
      if (destroyed || nextTheme === currentTheme) return;
      currentTheme = nextTheme;
      if (currentDiff) {
        revealPreview(renderRegDiffElement(currentDiff), false);
      }
    },
    destroy: () => {
      destroyed = true;
      queueMicrotask(() => root.unmount());
    },
  };
}

export const regPlugin: InteractiveCodeBlockSpec = {
  id: "reg",
  languages: ["reg", "register"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: false,
  supportsExtract: false,
  supportsDarkAdapt: false,
  defersVisibilitySwap: true,
  mountViewer: mountRegBlockViewer,
  slashItem: {
    id: "reg",
    label: "寄存器位域视图 (reg)",
    keywords: ["reg", "svd", "register", "jcq", "bit"],
    hint: "reg",
    iconKind: "reg",
  },
  insertItem: {
    kind: "reg",
    label: "寄存器位域块 (reg)",
  },
  langPresets: [{ info: "reg", aliases: ["register"] }],
  defaultTemplate: {
    language: "reg",
    info: "reg",
    live: false,
    code: "# svd: auto\nUSART1->CR1 = 0x0000200C",
  },
};

export const regDiffPlugin: InteractiveCodeBlockSpec = {
  id: "regdiff",
  languages: ["regdiff"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: false,
  supportsExtract: false,
  supportsDarkAdapt: false,
  defersVisibilitySwap: true,
  mountViewer: mountRegDiffBlockViewer,
  slashItem: {
    id: "regdiff",
    label: "寄存器预期/实测对比 (regdiff)",
    keywords: ["regdiff", "svd", "diff", "register", "jcqdb"],
    hint: "regdiff",
    iconKind: "reg",
  },
  insertItem: {
    kind: "regdiff",
    label: "寄存器对比块 (regdiff)",
  },
  langPresets: [{ info: "regdiff" }],
  defaultTemplate: {
    language: "regdiff",
    info: "regdiff",
    live: false,
    code: "# svd: auto\nUSART1->CR1\nexpect: 0x0000200C\nactual: 0x0000000C",
  },
};
