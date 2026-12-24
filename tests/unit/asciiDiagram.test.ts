import { describe, expect, it, vi } from "vitest";
import type { ContextMenuAction } from "@/types/emde";
import {
  asciiDiagramSpanClass,
  computeAsciiDiagramFitFontSize,
  isAsciiDiagramBlock,
  measureAsciiDiagramColumns,
  scanAsciiDiagramLineSpans,
} from "@/utils/asciiDiagram";
import { buildCodeBlockContextMenu } from "@/utils/contextMenuBuilder";

describe("asciiDiagram — detector, display-column metrics, and fit sizing", () => {
  it("detects Unicode box-drawing, pure ASCII boxes, waveforms, and trees in plain/bare fences only", () => {
    const unicodeBox = [
      "┌──────────────┐     ┌──────────────┐",
      "│  MCU 主控    │────▶│  FPGA 计数   │",
      "└──────────────┘     └──────────────┘",
    ].join("\n");
    expect(isAsciiDiagramBlock("text", unicodeBox)).toBe(true);
    expect(isAsciiDiagramBlock("", unicodeBox)).toBe(true);
    expect(isAsciiDiagramBlock("ascii", unicodeBox)).toBe(true);
    // Never misclassify real programming languages even if they have box comments
    expect(isAsciiDiagramBlock("c", unicodeBox)).toBe(false);
    expect(isAsciiDiagramBlock("rust", unicodeBox)).toBe(false);
    expect(isAsciiDiagramBlock("mermaid", unicodeBox)).toBe(false);

    const asciiBox = [
      "+----------+       +----------+",
      "| Host PC  | ====> | AG32 MCU |",
      "+----------+       +----------+",
    ].join("\n");
    expect(isAsciiDiagramBlock("text", asciiBox)).toBe(true);

    const tree = [
      "firmware/",
      "├── Core/",
      "└── Linker/",
    ].join("\n");
    expect(isAsciiDiagramBlock("", tree)).toBe(true);

    // Ordinary plain text paragraphs and logs must NOT activate diagram mode
    expect(isAsciiDiagramBlock("text", "Hello world\nJust two plain log lines.")).toBe(false);
    expect(isAsciiDiagramBlock("text", "Single line ┌──┐")).toBe(false);
  });

  it("measures 2:1 CJK/ASCII terminal display columns and computes clamped Fit-to-Width font sizes", () => {
    const line1 = "╔════════╗"; // 10 cols
    const line2 = "║ 中文AB ║"; // 1 + 1 + 4 + 2 + 1 + 1 = 10 cols
    expect(measureAsciiDiagramColumns(`${line1}\n${line2}`)).toEqual({
      maxCols: 10,
      lineCount: 2,
    });

    // Narrow diagram stays at base font size
    expect(computeAsciiDiagramFitFontSize(14.5, 750, 60)).toBe(14.5);
    // Wide 168-col diagram scales cleanly below base font size to fit 750px
    const fit168 = computeAsciiDiagramFitFontSize(14.5, 750, 168);
    expect(fit168).toBeGreaterThanOrEqual(7.2);
    expect(fit168).toBeLessThan(9);
  });

  it("exposes Fit-to-Width and Fullscreen Lightbox actions in diagram context menus", () => {
    const noop = vi.fn();
    const menu = buildCodeBlockContextMenu({
      showingPreview: false,
      core: { hasSelection: false, onCut: noop, onCopy: noop, onPaste: noop, onSelectAll: noop },
      collapsed: false,
      isPreviewable: false,
      isHtmlOrSvg: false,
      f8Term: null,
      hasF8Highlights: false,
      isAsciiDiagram: true,
      diagramFit: true,
      onCopyAll: noop,
      onToggleDiagramFit: noop,
      onExpandDiagram: noop,
      onToggleF8Term: noop,
      onClearAllF8: noop,
    });
    const fitItem = menu.find((e) => e.id === "toggle-diagram-fit") as ContextMenuAction;
    expect(fitItem?.label).toBe("适应宽度");
    expect(fitItem?.checked).toBe(true);
    expect(menu.some((e) => e.id === "expand-diagram")).toBe(true);
    expect(menu.some((e) => e.id === "toggle-wrap")).toBe(false);
  });

  it("tokenizes CJK runs and block/shade progress bars into non-overlapping diagram spans", () => {
    const cjkLine = "║  中英混排: MCU 侧通过 AHB-Lite 访问  ║";
    const cjkSpans = scanAsciiDiagramLineSpans(cjkLine);
    expect(cjkSpans.map((s) => ({ text: cjkLine.slice(s.from, s.to), kind: s.kind }))).toEqual([
      { text: "中英混排", kind: "cjk" },
      { text: "侧通过", kind: "cjk" },
      { text: "访问", kind: "cjk" },
    ]);

    const barLine = "  SRAM [████▓▓▒░░░] 48.2%";
    const barSpans = scanAsciiDiagramLineSpans(barLine);
    expect(
      barSpans.map((s) => ({
        text: barLine.slice(s.from, s.to),
        cls: asciiDiagramSpanClass(s.kind),
      }))
    ).toEqual([
      { text: "████", cls: "emde-dg-blk-full" },
      { text: "▓▓", cls: "emde-dg-blk-dark" },
      { text: "▒", cls: "emde-dg-blk-mid" },
      { text: "░░░", cls: "emde-dg-blk-track" },
    ]);
  });
});
