import React from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type {
  EndiannessMode,
  HexAnalysisOverrides,
  HexAnalysisResult,
  HexDiffResult,
  HexFieldNode,
  HexSelectionInspection,
  ThemeMode,
} from "@/types/emde";
import { bridge } from "@/services/bridge";
import { animateHeightTransition, replayViewFadeIn } from "@/utils/motion";
import { mountScrollPassthroughHost } from "@/viewers/scrollPassthroughHost";
import {
  HexViewer,
  formatClosedOffset,
  type HexInspectTarget,
} from "@/viewer/hex/HexViewer";
import type { HexAnchorRect } from "@/viewer/hex/HexMatrixCanvas";
import { HexDiffViewer } from "@/viewer/hex/HexDiffViewer";
import { rewriteHexBlockHeader } from "@/viewer/hex/hexHeaderRewrite";
import {
  buildNumericLiteralPeek,
  closeUnpinnedFloatingBitCalculator,
  formatNumberRadices,
  formatScientificReadout,
  openFloatingBitCalculator,
  parseNumericLiteral,
  type ParsedNumber,
} from "./engineeringDashboard";
import {
  ensureCtrlHoverGlobalTracking,
  hideCtrlHoverPeek,
  isCtrlNavActive,
  requestCtrlHoverPeek,
  scheduleHideCtrlHoverPeek,
  shouldPreserveCtrlHoverOnLeave,
  syncCtrlPressedClass,
} from "./ctrlHoverPeek";
import type { InteractiveCodeBlockSpec, InteractiveViewerContext } from "./codeBlockPlugins";

function buildParsedNumberForHexField(field: HexFieldNode): ParsedNumber | null {
  if (field.kind === "float") {
    const primary = field.displayValue.trim().split(/\s+/)[0] ?? "";
    return parseNumericLiteral(primary);
  }

  let val: bigint | null = null;
  if (field.rawInt !== null && field.rawInt !== undefined && Number.isFinite(field.rawInt)) {
    val = BigInt(Math.trunc(field.rawInt));
  } else if (field.hexValue) {
    const parsedHex = parseNumericLiteral(field.hexValue.trim());
    if (parsedHex) val = parsedHex.value;
  }
  if (val === null) return null;

  const isBitfield =
    field.bitWidth !== null && field.bitWidth !== undefined && field.bitWidth > 0;
  const byteSpan = Math.max(1, field.byteEnd - field.byteStart);
  const preferredBitWidth = isBitfield
    ? field.bitWidth! <= 8
      ? 8
      : field.bitWidth! <= 16
        ? 16
        : 32
    : byteSpan <= 1
      ? 8
      : byteSpan <= 2
        ? 16
        : byteSpan <= 4
          ? 32
          : 64;
  const preferredHexDigits = isBitfield
    ? Math.max(1, Math.ceil(field.bitWidth! / 4))
    : byteSpan * 2;
  const preferredBinBits = isBitfield
    ? Math.max(4, Math.ceil(field.bitWidth! / 4) * 4)
    : undefined;

  const radices = formatNumberRadices(val, {
    preferredBitWidth,
    preferredHexDigits,
    preferredBinBits,
  });
  const absNum = Number(val < 0n ? -val : val);
  return {
    raw: field.hexValue || String(val),
    inputBase: field.hexValue ? "HEX" : "DEC",
    value: val,
    preferredBitWidth,
    preferredHexDigits,
    preferredBinBits,
    ...radices,
    scientific: Number.isFinite(absNum) && absNum >= 1000 ? formatScientificReadout(Number(val), false) : null,
  };
}

function buildExtraRowsForHexField(field: HexFieldNode): Array<{ label: string; value: string }> | undefined {
  if (field.kind !== "fixedPoint") return undefined;
  const primary = field.displayValue.trim().split(/\s+/)[0] ?? "";
  if (!primary) return undefined;
  const tagMatch = /^(q\d+)/i.exec(field.typeLabel.trim());
  const label = tagMatch ? tagMatch[1].toUpperCase() : "FIX";
  return [{ label, value: primary }];
}

function buildParsedNumberForBytes(bytes: Uint8Array, endian: EndiannessMode): ParsedNumber | null {
  if (bytes.length === 0 || bytes.length > 8) return null;
  let val = 0n;
  if (endian === "big") {
    for (let i = 0; i < bytes.length; i++) {
      val = (val << 8n) | BigInt(bytes[i]);
    }
  } else {
    for (let i = bytes.length - 1; i >= 0; i--) {
      val = (val << 8n) | BigInt(bytes[i]);
    }
  }
  const hexDigits = bytes.length * 2;
  const preferredBitWidth =
    bytes.length <= 1 ? 8 : bytes.length <= 2 ? 16 : bytes.length <= 4 ? 32 : 64;
  const raw = `0x${val.toString(16).toUpperCase().padStart(hexDigits, "0")}`;
  const radices = formatNumberRadices(val, {
    preferredBitWidth,
    preferredHexDigits: hexDigits,
  });
  const absNum = Number(val);
  return {
    raw,
    inputBase: "HEX",
    value: val,
    preferredBitWidth,
    preferredHexDigits: hexDigits,
    ...radices,
    scientific:
      Number.isFinite(absNum) && absNum >= 1000 ? formatScientificReadout(absNum, false) : null,
  };
}

function buildParsedNumberForTarget(target: HexInspectTarget): ParsedNumber | null {
  if (target.kind === "field") return buildParsedNumberForHexField(target.field);
  return buildParsedNumberForBytes(target.bytes, target.endian);
}

function buildExtraRowsForTarget(
  target: HexInspectTarget
): Array<{ label: string; value: string }> | undefined {
  if (target.kind !== "field") return undefined;
  return buildExtraRowsForHexField(target.field);
}

function buildHexTargetNumericPeek(target: HexInspectTarget, parsed: ParsedNumber) {
  const base = buildNumericLiteralPeek(parsed);
  if (target.kind === "field") {
    const offTag = formatClosedOffset(target.field);
    const widthTag = parsed.isFloat ? "f32" : `${parsed.bitWidth}-bit`;
    const extras = buildExtraRowsForHexField(target.field);
    return {
      ...base,
      scopeLabel: `${target.field.name} ${offTag} · ${widthTag}`,
      ...(extras && extras.length > 0
        ? {
            metaRight: `${extras[0].label} = ${extras[0].value}`,
            metaTone: "accent" as const,
          }
        : {}),
    };
  }
  const offTag =
    target.bytes.length > 1
      ? `[${target.offset}:${target.offset + target.bytes.length - 1}]`
      : `[${target.offset}]`;
  const ownerPrefix = target.ownerField ? `${target.ownerField.name} ` : "";
  return {
    ...base,
    scopeLabel: `${ownerPrefix}${offTag} · ${parsed.bitWidth}-bit`,
  };
}

function buildInspectCacheKey(target: HexInspectTarget, parsed: ParsedNumber): string {
  if (target.kind === "field") {
    return `hex-field:${target.field.id}:${parsed.raw}:${parsed.bitWidth}:${target.field.typeLabel}`;
  }
  const owner = target.ownerField?.id ?? "raw";
  return `hex-byte:${owner}:${target.offset}:${target.bytes.length}:${parsed.raw}:${target.endian}`;
}

let hexViewerSeq = 0;

function mountHexBlockViewer(ctx: InteractiveViewerContext) {
  ensureCtrlHoverGlobalTracking();
  ctx.previewContainer.innerHTML = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-hex-plugin-host";

  const overlayId = `hex-viewer-${++hexViewerSeq}`;
  let clearSelectionTick = 0;

  const root: Root = createRoot(hostEl);
  let destroyed = false;
  let swapped = false;
  let seq = 0;
  let currentTheme = ctx.theme;
  let currentAnalysis: HexAnalysisResult | null = null;
  let currentOverrides: HexAnalysisOverrides = {};
  let currentSelOffset: number | undefined;
  let currentSelLen: number | undefined;
  let currentSelInfo: HexSelectionInspection | null = null;
  let activeBinaryHandle: string | null = null;
  let hoveredInspectTarget: {
    target: HexInspectTarget;
    anchorRect: HexAnchorRect;
    anchorEl?: HTMLElement | null;
  } | null = null;

  const showQuickPeekFor = (
    target: HexInspectTarget,
    anchorRect: HexAnchorRect,
    anchorEl?: HTMLElement | null
  ) => {
    if (destroyed) return;
    if (anchorEl && !anchorEl.isConnected) return;
    const parsed = buildParsedNumberForTarget(target);
    if (!parsed) return;
    syncCtrlPressedClass(true);
    const liveRect =
      anchorEl && anchorEl.tagName !== "CANVAS"
        ? (() => {
            const r = anchorEl.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          })()
        : anchorRect;
    requestCtrlHoverPeek({
      cacheKey: buildInspectCacheKey(target, parsed),
      anchorRect: liveRect,
      fetchPeek: async () => buildHexTargetNumericPeek(target, parsed),
    });
  };

  // Pressing Ctrl while resting on a segment, byte token, or Dump cell pops quick-peek immediately
  const onCtrlKeyDown = (ev: KeyboardEvent) => {
    if (destroyed || !hoveredInspectTarget) return;
    if (ev.key === "Control" || ev.key === "Meta") {
      showQuickPeekFor(
        hoveredInspectTarget.target,
        hoveredInspectTarget.anchorRect,
        hoveredInspectTarget.anchorEl
      );
    }
  };
  window.addEventListener("keydown", onCtrlKeyDown);

  const passthrough = mountScrollPassthroughHost({
    container: ctx.previewContainer,
    content: hostEl,
    overlayId,
    mode: "native",
    escBtn: ctx.escBtn,
    yieldCtrlWheel: true,
    onActivate: () => {
      pushInspector(false);
    },
    onEscape: () => {
      clearSelectionTick += 1;
      currentSelOffset = undefined;
      currentSelLen = undefined;
      currentSelInfo = null;
      if (currentAnalysis) {
        renderViewer(currentAnalysis, false);
      }
      pushInspector(false);
    },
  });

  const revealPreview = (el: React.ReactElement, syncFlush: boolean) => {
    if (destroyed || !ctx.isStillActive()) return;
    const liveFromHeight =
      !swapped && ctx.animate ? ctx.bodyEl.getBoundingClientRect().height : 0;
    if (syncFlush && !swapped) {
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

  const renderError = (msg: string) => {
    revealPreview(React.createElement("div", { className: "emde-hex-empty" }, msg), true);
  };

  if (!ctx.animate) {
    ctx.cmContainer.style.display = "none";
    ctx.previewContainer.style.display = "block";
    swapped = true;
  }

  const pushInspector = (autoOpen = false) => {
    if (destroyed || !currentAnalysis) return;
    const pos = ctx.getPos?.() ?? 0;
    const label =
      currentAnalysis.label ||
      currentAnalysis.boundStructName ||
      currentAnalysis.directives.file?.path ||
      "hex";
    ctx.onSelectInspector?.({
      kind: "hex",
      pos,
      label,
      byteLength: currentAnalysis.totalBytes,
      offset: currentSelOffset,
      structName: currentAnalysis.boundStructName ?? undefined,
      analysis: currentAnalysis,
      selectionOffset: currentSelOffset,
      selectionLength: currentSelLen,
      selectionInfo: currentSelInfo,
      overrides: currentOverrides,
      autoOpen,
      onPreviewOverrides: (nextOv) => {
        if (destroyed) return;
        currentOverrides = nextOv;
        void runAnalysis(nextOv, true);
      },
      onWriteHeader: ctx.isReadOnly
        ? undefined
        : (ovToWrite) => {
            if (destroyed) return;
            const rewritten = rewriteHexBlockHeader(ctx.code, ovToWrite);
            currentOverrides = {};
            ctx.onReplaceCode?.(rewritten);
          },
    });
  };

  let cachedSliceHandle: string | null = null;
  let cachedFetchSlice: ((offset: number, length: number) => Promise<Uint8Array>) | undefined;
  let selectInspectTimer: number | null = null;
  let pendingSelectPayload: {
    analysis: HexAnalysisResult;
    handle: string | null;
    offset: number;
    length: number;
    bytes: Uint8Array;
  } | null = null;

  const flushSelectInspect = () => {
    selectInspectTimer = null;
    const pending = pendingSelectPayload;
    pendingSelectPayload = null;
    if (!pending || destroyed) return;
    const inspectSeq = ++seq;
    void bridge
      .inspectHexSelection({
        bytes: pending.bytes.length > 0 ? Array.from(pending.bytes) : null,
        binaryHandle: pending.bytes.length === 0 ? pending.handle : null,
        offset: pending.analysis.fileOffset + pending.offset,
        length: Math.min(8, Math.max(1, pending.length)),
        endian: pending.analysis.endian,
      })
      .then((info) => {
        if (destroyed || inspectSeq !== seq) return;
        currentSelInfo = info;
        pushInspector(false);
      })
      .catch(() => {
        if (!destroyed) pushInspector(false);
      });
  };

  const renderViewer = (analysis: HexAnalysisResult, syncFlush = false) => {
    if (destroyed) return;
    const handle = analysis.binaryHandle ?? null;
    if (handle !== cachedSliceHandle) {
      cachedSliceHandle = handle;
      cachedFetchSlice = handle
        ? (offset: number, length: number) => bridge.readBinarySlice(handle, offset, length)
        : undefined;
    }
    const fetchSlice = cachedFetchSlice;

    revealPreview(
      React.createElement(HexViewer, {
        analysis,
        theme: currentTheme,
        clearSelectionTick,
        fetchSlice,
        onOpenInspector: () => pushInspector(true),
        onClickInspect: (
          target: HexInspectTarget,
          anchorRect: HexAnchorRect,
          ev: React.MouseEvent,
          anchorEl?: HTMLElement | null,
          getAnchorRect?: () => HexAnchorRect | null
        ) => {
          // Match global EMDE numeric grammar: Ctrl+Click (or Sticky Ctrl) formally opens the floating calculator
          if (!isCtrlNavActive(ev)) return;
          const parsed = buildParsedNumberForTarget(target);
          if (!parsed) return;
          hideCtrlHoverPeek();
          const rawCopyText =
            target.kind === "field" ? target.field.hexValue || parsed.raw : parsed.raw;
          openFloatingBitCalculator({
            parsed,
            extraRows: buildExtraRowsForTarget(target),
            rawCopyText,
            anchorBox: anchorRect,
            pointer: { x: ev.clientX, y: ev.clientY },
            getDocKey: () => ctx.getDocPath?.() ?? "hex",
            scrollContainer:
              anchorEl?.closest(".emde-document-scroll, .emde-ctx-md-rendered") ??
              hostEl.closest(".emde-document-scroll, .emde-ctx-md-rendered"),
            getAnchorBox: () => {
              if (getAnchorRect) return getAnchorRect();
              if (!anchorEl || !anchorEl.isConnected) return null;
              const r = anchorEl.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            },
            onEscapeClose: () => {
              clearSelectionTick += 1;
              currentSelOffset = undefined;
              currentSelLen = undefined;
              currentSelInfo = null;
              if (currentAnalysis) {
                renderViewer(currentAnalysis, false);
              }
              pushInspector(false);
            },
          });
        },
        onHoverInspect: (
          target: HexInspectTarget | null,
          anchorRect: HexAnchorRect | null,
          ev: React.MouseEvent,
          anchorEl?: HTMLElement | null
        ) => {
          if (!target || !anchorRect) {
            hoveredInspectTarget = null;
            if (!shouldPreserveCtrlHoverOnLeave(ev.nativeEvent)) {
              scheduleHideCtrlHoverPeek();
            }
            return;
          }
          hoveredInspectTarget = { target, anchorRect, anchorEl };
          if (!isCtrlNavActive(ev)) return;
          showQuickPeekFor(target, anchorRect, anchorEl);
        },
        onLeaveInspect: (ev: React.MouseEvent) => {
          hoveredInspectTarget = null;
          if (shouldPreserveCtrlHoverOnLeave(ev.nativeEvent)) return;
          scheduleHideCtrlHoverPeek();
        },
        onClearSelection: () => {
          closeUnpinnedFloatingBitCalculator();
          currentSelOffset = undefined;
          currentSelLen = undefined;
          currentSelInfo = null;
          pushInspector(false);
        },
        onSelectBytes: (offset: number, length: number, bytes: Uint8Array) => {
          currentSelOffset = offset;
          currentSelLen = length;
          pendingSelectPayload = { analysis, handle, offset, length, bytes };
          if (selectInspectTimer === null) {
            selectInspectTimer = window.setTimeout(flushSelectInspect, 80);
          }
        },
      }),
      syncFlush
    );
  };

  const runAnalysis = async (overrides: HexAnalysisOverrides, notifyAfter = false) => {
    const reqSeq = ++seq;
    const hasOv = Object.values(overrides).some((v) => v !== undefined && v !== "");
    try {
      const docPath = ctx.getDocPath?.() ?? null;
      const needsPeerCode =
        /(?:^|\n)\s*#\s*bind\s*:/i.test(ctx.code) ||
        Boolean(overrides.structName && overrides.structName.trim().length > 0);
      const peerCode = needsPeerCode ? ctx.getPeerCode?.() ?? null : null;
      const res = await bridge.analyzeHexBlock({
        code: ctx.code,
        docPath,
        peerCode,
        overrides: hasOv ? overrides : null,
      });
      if (destroyed || reqSeq !== seq || !ctx.isStillActive()) {
        if (res.binaryHandle && res.binaryHandle !== activeBinaryHandle) {
          void bridge.closeBinarySource(res.binaryHandle).catch(() => {});
        }
        return;
      }
      if (activeBinaryHandle && activeBinaryHandle !== res.binaryHandle) {
        void bridge.closeBinarySource(activeBinaryHandle).catch(() => {});
      }
      activeBinaryHandle = res.binaryHandle ?? null;
      currentAnalysis = res;
      renderViewer(res, ctx.animate);

      // Re-inspect active byte selection under new endianness if any
      if (currentSelOffset !== undefined && currentSelLen !== undefined) {
        const inlineSlice =
          res.inlineBytes && currentSelOffset < res.inlineBytes.length
            ? res.inlineBytes.slice(
                currentSelOffset,
                Math.min(res.inlineBytes.length, currentSelOffset + Math.min(8, currentSelLen))
              )
            : null;
        try {
          currentSelInfo = await bridge.inspectHexSelection({
            bytes: inlineSlice && inlineSlice.length > 0 ? inlineSlice : null,
            binaryHandle: !inlineSlice ? res.binaryHandle ?? null : null,
            offset: res.fileOffset + currentSelOffset,
            length: Math.min(8, Math.max(1, currentSelLen)),
            endian: res.endian,
          });
        } catch {
          // keep previous selection info
        }
      }

      if (notifyAfter) {
        pushInspector(false);
      }
    } catch (err) {
      if (destroyed || reqSeq !== seq) return;
      renderError(`解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  void runAnalysis(currentOverrides, false);

  return {
    handlesVisibilitySwap: true,
    deactivate: () => passthrough.deactivate(),
    onThemeChange: (nextTheme: ThemeMode) => {
      if (destroyed || nextTheme === currentTheme) return;
      currentTheme = nextTheme;
      if (currentAnalysis) {
        renderViewer(currentAnalysis, false);
      }
    },
    destroy: () => {
      destroyed = true;
      seq += 1;
      hoveredInspectTarget = null;
      if (selectInspectTimer !== null) {
        window.clearTimeout(selectInspectTimer);
        selectInspectTimer = null;
      }
      pendingSelectPayload = null;
      window.removeEventListener("keydown", onCtrlKeyDown);
      passthrough.destroy();
      const handleToClose = activeBinaryHandle;
      activeBinaryHandle = null;
      if (handleToClose) {
        void bridge.closeBinarySource(handleToClose).catch(() => {});
      }
      queueMicrotask(() => root.unmount());
    },
  };
}

function mountHexDiffBlockViewer(ctx: InteractiveViewerContext) {
  ctx.previewContainer.innerHTML = "";
  const hostEl = document.createElement("div");
  hostEl.className = "emde-hex-plugin-host";

  const overlayId = `hexdiff-viewer-${++hexViewerSeq}`;
  const passthrough = mountScrollPassthroughHost({
    container: ctx.previewContainer,
    content: hostEl,
    overlayId,
    mode: "native",
    escBtn: ctx.escBtn,
    yieldCtrlWheel: true,
  });

  const root: Root = createRoot(hostEl);
  let destroyed = false;
  let swapped = false;
  let currentTheme = ctx.theme;
  let currentDiff: HexDiffResult | null = null;

  const revealPreview = (el: React.ReactElement, syncFlush: boolean) => {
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

  if (!ctx.animate) {
    ctx.cmContainer.style.display = "none";
    ctx.previewContainer.style.display = "block";
    swapped = true;
  }

  void bridge
    .analyzeHexDiff({
      code: ctx.code,
      docPath: ctx.getDocPath?.() ?? null,
    })
    .then((diff: HexDiffResult) => {
      currentDiff = diff;
      revealPreview(React.createElement(HexDiffViewer, { diff, theme: currentTheme }), ctx.animate);
    })
    .catch((err) => {
      revealPreview(
        React.createElement(
          "div",
          { className: "emde-hex-empty" },
          `对比失败：${err instanceof Error ? err.message : String(err)}`
        ),
        ctx.animate
      );
    });

  return {
    handlesVisibilitySwap: true,
    deactivate: () => passthrough.deactivate(),
    onThemeChange: (nextTheme: ThemeMode) => {
      if (destroyed || nextTheme === currentTheme) return;
      currentTheme = nextTheme;
      if (currentDiff) {
        revealPreview(
          React.createElement(HexDiffViewer, { diff: currentDiff, theme: currentTheme }),
          false
        );
      }
    },
    destroy: () => {
      destroyed = true;
      passthrough.destroy();
      queueMicrotask(() => root.unmount());
    },
  };
}

export const hexPlugin: InteractiveCodeBlockSpec = {
  id: "hex",
  languages: ["hex", "hexdump"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: true,
  supportsExtract: false,
  supportsDarkAdapt: false,
  defersVisibilitySwap: true,
  mountViewer: mountHexBlockViewer,
  inspectorPayload: () => null,
  slashItem: {
    id: "hex",
    label: "字节流协议解析",
    keywords: ["hex", "bytes", "protocol", "crc", "zjl"],
    hint: "hex",
    iconKind: "hex",
  },
  insertItem: {
    kind: "hex",
    label: "字节流协议块 (hex)",
  },
  langPresets: [{ info: "hex", aliases: ["hexdump"] }],
  defaultTemplate: {
    language: "hex",
    info: "hex",
    live: false,
    code: "# fields: u16be head; u8 len; u8 payload[len]; u16le crc;\n# verify: crc16-modbus range=0..-2 target=-2..\nAA 55 04 11 22 33 44 E2 9A",
  },
};

export const hexDiffPlugin: InteractiveCodeBlockSpec = {
  id: "hexdiff",
  languages: ["hexdiff"],
  defaultPreview: ({ hasContent }) => hasContent,
  usesScrollPassthrough: true,
  supportsExtract: false,
  supportsDarkAdapt: false,
  defersVisibilitySwap: true,
  mountViewer: mountHexDiffBlockViewer,
  slashItem: {
    id: "hexdiff",
    label: "字节流对比 (hexdiff)",
    keywords: ["hexdiff", "diff", "binary", "ihex", "db"],
    hint: "hexdiff",
    iconKind: "hex",
  },
  insertItem: {
    kind: "hexdiff",
    label: "字节流对比块 (hexdiff)",
  },
  langPresets: [{ info: "hexdiff" }],
  defaultTemplate: {
    language: "hexdiff",
    info: "hexdiff",
    live: false,
    code: "AA 55 01 02 03 04 05 06\n---\nAA 55 FF 01 02 03 04 05 06",
  },
};
