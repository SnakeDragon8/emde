// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  MERMAID_MIN_READABLE_SCALE,
  buildMermaidConfig,
  computeMermaidDisplaySize,
  normalizeMermaidSvg,
  parseSvgElementSafe,
} from "@/codeblock/mermaidPreview";

describe("mermaidPreview", () => {
  it("builds ELK DEPTH_FIRST config with EMDE theme tokens for dark, light, and sepia", () => {
    const dark = buildMermaidConfig("dark");
    const light = buildMermaidConfig("light");
    const sepia = buildMermaidConfig("sepia");

    expect(dark.layout).toBe("elk");
    expect(dark.securityLevel).toBe("strict");
    expect(dark.theme).toBe("base");
    expect(dark.elk?.cycleBreakingStrategy).toBe("DEPTH_FIRST");
    expect(dark.elk?.nodePlacementStrategy).toBe("NETWORK_SIMPLEX");
    expect(dark.markdownAutoWrap).toBe(true);
    expect(dark.flowchart?.wrappingWidth).toBeLessThanOrEqual(220);
    expect(dark.themeVariables?.background).toBe("#151517");
    expect(dark.themeVariables?.specialStateColor).toBe("#e4e4e7");
    expect(dark.themeCSS).toContain("opacity: 1 !important");
    expect(dark.themeCSS).toContain("border: none !important");
    expect(dark.themeCSS).toContain("letter-spacing: 0 !important");
    expect(dark.themeCSS).toContain("overflow: visible !important");

    expect(light.themeVariables?.background).toBe("#ffffff");
    expect(light.themeVariables?.specialStateColor).toBe("#3a3a3c");

    expect(sepia.themeVariables?.background).toBe("#f7f5eb");
    expect(sepia.themeVariables?.specialStateColor).toBe("#3d3b36");
  });

  it("prevents wide diagrams from shrinking into unreadable ant-text", () => {
    // Narrow diagram stays centered at 100%
    const narrow = computeMermaidDisplaySize(346, 416, 740);
    expect(narrow).toEqual({ width: 346, height: 416, scale: 1, scrollable: false });

    // Moderately wide diagram shrinks gently above readability floor without scrollbars
    const medium = computeMermaidDisplaySize(820, 200, 740);
    expect(medium.scrollable).toBe(false);
    expect(medium.scale).toBeCloseTo(740 / 820, 4);
    expect(medium.width).toBe(740);

    // Ultra-wide 5-stage roadmap clamps at MIN_READABLE_SCALE and becomes horizontally scrollable
    const wide = computeMermaidDisplaySize(1182, 126, 740);
    expect(wide.scale).toBe(MERMAID_MIN_READABLE_SCALE);
    expect(wide.scrollable).toBe(true);
    expect(wide.width).toBe(Math.round(1182 * MERMAID_MIN_READABLE_SCALE));
    expect(wide.height).toBe(Math.round(126 * MERMAID_MIN_READABLE_SCALE));
  });

  it("normalizes Mermaid SVG dimensions, lifts edgeLabels above edgePaths, and sanitizes unsafe markup", () => {
    const raw = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 320" width="100%" style="max-width: 800px; --custom: 1">',
      '  <script>alert(1)</script>',
      '  <g class="root">',
      '    <g class="edgeLabels"><g class="edgeLabel"><foreignObject width="120" height="24"><div class="labelBkg"><p>OK</p></div></foreignObject></g></g>',
      '    <g class="edges edgePaths"><path d="M0 0 L10 10" onload="evil()" /></g>',
      '    <a href="javascript:evil()"><text>link</text></a>',
      "  </g>",
      "</svg>",
    ].join("");

    const res = normalizeMermaidSvg(raw);
    expect(res.width).toBe(800);
    expect(res.height).toBe(320);
    expect(res.svg).not.toContain("<script");
    expect(res.svg).not.toContain("onload");
    expect(res.svg).not.toContain("javascript:");
    expect(res.svg).not.toContain("max-width");
    expect(res.svg).toContain("--custom: 1");
    expect(res.svg).toContain('overflow="visible"');

    // edgeLabels must be ordered AFTER edgePaths in paint order
    const pathsIdx = res.svg.indexOf('class="edges edgePaths"');
    const labelsIdx = res.svg.indexOf('class="edgeLabels"');
    expect(pathsIdx).toBeGreaterThan(-1);
    expect(labelsIdx).toBeGreaterThan(pathsIdx);
  });

  it("parses HTML5-serialized Mermaid SVG containing unclosed <br> inside foreignObject", () => {
    const html5Svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1182 126" width="100%" style="max-width: 1182px;">',
      '  <g class="nodes"><g class="node"><foreignObject width="180" height="80">',
      '    <div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel"><p>阶段 1：基础通关<br>(2~3 周)<br>上册 第 6 &amp; 8 章</p></span></div>',
      "  </foreignObject></g></g>",
      "</svg>",
    ].join("");

    const normalized = normalizeMermaidSvg(html5Svg);
    expect(normalized.width).toBe(1182);
    expect(normalized.height).toBe(126);
    expect(normalized.svg).not.toContain("parsererror");
    expect(normalized.svg).toContain("阶段 1：基础通关");

    const el = parseSvgElementSafe(normalized.svg);
    expect(el).not.toBeNull();
    expect(el?.tagName.toLowerCase()).toBe("svg");
    expect(el?.textContent).toContain("上册 第 6 & 8 章");
  });
});
