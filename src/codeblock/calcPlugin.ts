import React from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { bridge } from "@/services/bridge";
import type { CalcBlockResult, CalcOverrideValue } from "@/types/emde";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import {
  CalcViewer,
  type CalcAnchorRect,
  type CalcNumericTarget,
} from "@/viewer/calc/CalcViewer";
import { rewriteCalcSourceOverrides } from "@/viewer/calc/calcRewrite";
import {
  buildNumericLiteralPeek,
  closeUnpinnedFloatingBitCalculator,
  formatNumberRadices,
  formatScientificReadout,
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

function buildParsedNumberForCalc(target: CalcNumericTarget): ParsedNumber | null {
  if (!Number.isFinite(target.value)) return null;
  const rounded = Math.round(target.value);
  const absInt = BigInt(Math.max(0, Math.abs(rounded)));
  const isNeg = rounded < 0;
  const val = isNeg ? -absInt : absInt;
  const preferredBitWidth = absInt > 0xffff_ffffn ? 64 : absInt > 0xffffn ? 32 : 16;
  const preferredHexDigits = preferredBitWidth / 4;
  const radices = formatNumberRadices(val, {
    preferredBitWidth,
    preferredHexDigits,
  });
  return {
    raw: target.hexValue ?? target.formatted,
    inputBase: target.hexValue ? "HEX" : "DEC",
    value: val,
    preferredBitWidth,
    preferredHexDigits,
    ...radices,
    scientific:
      Math.abs(target.value) >= 1000 || (target.value !== 0 && Math.abs(target.value) < 0.01)
        ? formatScientificReadout(target.value, false)
        : null,
  };
}

function mountCalcBlockViewer(ctx: InteractiveViewerContext) {
  ensureCtrlHoverGlobalTracking();
  ctx.previewContainer.textContent = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-calc-plugin-host";
  ctx.previewContainer.appendChild(hostEl);
  const root: Root = createRoot(hostEl);

  let destroyed = false;
  let swapped = false;
  let ownsPeek = false;
  let reqSeq = 0;
  let overrides: Record<string, CalcOverrideValue> = {};
  let lastResult: CalcBlockResult | null = null;
  let debounceTimer: number | null = null;

  const handleValueCtrlHover = (target: CalcNumericTarget, rect: CalcAnchorRect) => {
    const parsed = buildParsedNumberForCalc(target);
    if (!parsed) return;
    ownsPeek = true;
    requestCtrlHoverPeek({
      cacheKey: `calc:${target.label}:${target.value}`,
      anchorRect: rect,
      fetchPeek: async () => ({
        ...buildNumericLiteralPeek(parsed),
        scopeLabel: target.label,
        metaRight: target.formatted,
      }),
    });
  };

  const handleValueCtrlLeave = (preserve: boolean) => {
    if (!ownsPeek) return;
    if (preserve) {
      scheduleHideCtrlHoverPeek();
    } else {
      ownsPeek = false;
      hideCtrlHoverPeek();
    }
  };

  const handleValueCtrlClick = (
    target: CalcNumericTarget,
    rect: CalcAnchorRect,
    pointer: { x: number; y: number }
  ) => {
    const parsed = buildParsedNumberForCalc(target);
    if (!parsed) return;
    ownsPeek = false;
    hideCtrlHoverPeek();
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

  const renderCurrent = () => {
    if (!lastResult) return;
    revealPreview(
      React.createElement(CalcViewer, {
        result: lastResult,
        overrides,
        readOnly: ctx.isReadOnly,
        onChangeOverride: (name: string, value: CalcOverrideValue) => {
          overrides = { ...overrides, [name]: value };
          // Re-render immediately so sliders track at 60fps while IPC evaluates
          renderCurrent();
          if (debounceTimer !== null) window.clearTimeout(debounceTimer);
          debounceTimer = window.setTimeout(() => {
            debounceTimer = null;
            runEval();
          }, 32);
        },
        onResetOverrides: () => {
          overrides = {};
          runEval();
        },
        onWriteBack:
          ctx.isReadOnly || !ctx.onReplaceCode
            ? undefined
            : () => {
                const nextCode = rewriteCalcSourceOverrides(ctx.code, overrides);
                overrides = {};
                ctx.onReplaceCode?.(nextCode);
              },
        onDoubleClickToSource: ctx.isReadOnly ? undefined : ctx.onDoubleClickToSource,
        onValueCtrlHover: handleValueCtrlHover,
        onValueCtrlLeave: handleValueCtrlLeave,
        onValueCtrlClick: handleValueCtrlClick,
        isCtrlPressed: isCtrlNavActive,
      })
    );
  };

  const runEval = () => {
    const seq = ++reqSeq;
    const hasOv = Object.keys(overrides).length > 0;
    void bridge
      .analyzeCalcBlock(ctx.code, hasOv ? overrides : undefined)
      .then((res) => {
        if (destroyed || !ctx.isStillActive() || seq !== reqSeq) return;
        lastResult = res;
        renderCurrent();
      })
      .catch((err) => {
        if (destroyed || !ctx.isStillActive() || seq !== reqSeq) return;
        revealPreview(
          React.createElement(
            "div",
            { className: "emde-calc-root" },
            React.createElement(
              "div",
              { className: "emde-mm-diag is-error" },
              `工程计算失败：${err instanceof Error ? err.message : String(err)}`
            )
          )
        );
      });
  };

  // On initial non-animated mount, hide raw source immediately; during 源码 -> 预览 toggle,
  // keep source visible until Rust evaluation finishes so there is zero loading-flash jitter.
  if (!ctx.animate) {
    ctx.cmContainer.style.display = "none";
    ctx.previewContainer.style.display = "block";
    swapped = true;
  }

  runEval();

  return {
    handlesVisibilitySwap: true,
    onThemeChange: () => {},
    destroy: () => {
      destroyed = true;
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
        debounceTimer = null;
      }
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

export const calcPlugin: InteractiveCodeBlockSpec = {
  id: "calc",
  languages: ["calc"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: false,
  supportsExtract: false,
  supportsDarkAdapt: false,
  mountViewer: mountCalcBlockViewer,
  slashItem: {
    id: "calc",
    label: "工程参数计算块 (PWM / 滤波 / 断言)",
    keywords: ["calc", "formula", "pwm", "filter", "jisuan", "gongshi"],
    hint: "calc",
    iconKind: "calc",
  },
  insertItem: {
    kind: "calc",
    label: "工程参数计算块 (calc)",
  },
  langPresets: [{ info: "calc" }],
  defaultTemplate: {
    language: "calc",
    info: "calc",
    live: false,
    code: `# title: TIM1 中心对齐 PWM 与 RC 滤波计算
f_clk = 168MHz
psc = 0        # @range(0, 15, 1) 预分频
arr = 4199     # @range(100, 10000, 1) 自动重装载值
f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz)
assert f_pwm == 20kHz +/- 0.5%`,
  },
};
