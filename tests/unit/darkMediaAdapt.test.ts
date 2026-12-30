import { describe, expect, it, vi } from "vitest";
import {
  clearMediaDarkOverrides,
  getMediaDarkOverride,
  hashDarkHint,
  isSvgAssetUrl,
  makeMediaAdaptKey,
  resolveImageDarkMode,
  resolveImageThemeVisibility,
  setMediaDarkOverride,
  shouldAutoAdaptSandboxInDark,
  subscribeMediaDarkAdapt,
} from "@/utils/darkMediaAdapt";
import { deriveThemeVariantCandidates, shouldSkipAutoVariantProbe } from "@/utils/themeImageNaming";
import { buildSandboxedSrcdoc, patchSandboxMonospaceCjkFallback } from "@/viewers/htmlSandboxUtils";

describe("Dark-mode HTML/SVG sandbox & image adaptation (Scheme C)", () => {
  it("fixes button/form text inheritance and color-scheme for theme-aware dark HTML without inverting", () => {
    const html = `<!DOCTYPE html><html><head><style>
      body { background: transparent; color: var(--emde-fg, #1e293b); }
      .seg { background: rgba(37, 99, 235, 0.08); }
    </style></head><body><button class="seg">CCMRAM</button></body></html>`;

    const built = buildSandboxedSrcdoc(html, "html", "dark");
    expect(built.autoDarkCandidate).toBe(false);
    expect(built.darkAdapt).toBe("native");
    expect(built.srcdoc).toContain("color-scheme: dark;");
    expect(built.srcdoc).toContain("-webkit-font-smoothing: auto;");
    expect(built.srcdoc).toContain("button, input, select, textarea");
    expect(built.srcdoc).toContain("color: inherit;");
    expect(built.srcdoc).toContain("--emde-fg:#f5f5f7;");
  });

  it("injects CJK sans fallback before generic monospace to block Windows SimSun fallback", () => {
    const cssPatched = patchSandboxMonospaceCjkFallback(
      `<style>.d { font-family: 'JetBrains Mono', Consolas, monospace; }</style><div style='font-family: Consolas, monospace'>零等待</div><text font-family="Consolas, monospace">触发</text>`
    );
    expect(cssPatched).toContain(
      "font-family: 'JetBrains Mono', Consolas, HarmonyOS Sans SC, Noto Sans SC, PingFang SC, Microsoft YaHei UI, monospace;"
    );
    expect(cssPatched).toContain(
      "style='font-family: Consolas, HarmonyOS Sans SC, Noto Sans SC, PingFang SC, Microsoft YaHei UI, monospace'"
    );
    expect(cssPatched).toContain(
      'font-family="Consolas, HarmonyOS Sans SC, Noto Sans SC, PingFang SC, Microsoft YaHei UI, monospace"'
    );

    // Already having a CJK sans fallback stays untouched (idempotent)
    const idempotent = patchSandboxMonospaceCjkFallback(cssPatched);
    expect(idempotent).toBe(cssPatched);
  });

  it("auto-adapts external light-only HTML and standalone SVG in dark mode with original override support", () => {
    const lightHtml = `<!DOCTYPE html><html><head><style>body { background: #ffffff; color: #0f172a; }</style></head><body><h1>Card</h1></body></html>`;
    const adapted = buildSandboxedSrcdoc(lightHtml, "html", "dark");
    expect(adapted.autoDarkCandidate).toBe(true);
    expect(adapted.darkAdapt).toBe("invert");
    expect(adapted.srcdoc).toContain("color-scheme: light;");
    expect(adapted.srcdoc).toContain("background: #ffffff;");

    const orig = buildSandboxedSrcdoc(lightHtml, "html", "dark", "original");
    expect(orig.darkAdapt).toBe("original");
    expect(orig.srcdoc).toContain("color-scheme: light;");

    const svg = `<svg viewBox="0 0 100 40"><rect width="100" height="40" fill="#f8fafc"/><text fill="#0f172a">MCU</text></svg>`;
    const svgBuilt = buildSandboxedSrcdoc(svg, "svg", "dark");
    expect(svgBuilt.autoDarkCandidate).toBe(true);
    expect(svgBuilt.darkAdapt).toBe("invert");

    // In light theme, nothing is inverted
    expect(buildSandboxedSrcdoc(lightHtml, "html", "light").darkAdapt).toBe("native");
    expect(buildSandboxedSrcdoc(svg, "svg", "light").darkAdapt).toBe("native");
  });

  it("never auto-inverts already-dark HTML or plain unstyled fragments", () => {
    const darkHtml = `<style>body { background: #0f172a; color: #e2e8f0; }</style><div>Dark</div>`;
    expect(shouldAutoAdaptSandboxInDark(darkHtml, "html")).toBe(false);
    expect(buildSandboxedSrcdoc(darkHtml, "html", "dark").darkAdapt).toBe("native");

    const plainFragment = `<div>Hello <strong>world</strong></div>`;
    expect(shouldAutoAdaptSandboxInDark(plainFragment, "html")).toBe(false);
    expect(buildSandboxedSrcdoc(plainFragment, "html", "dark").darkAdapt).toBe("native");
  });

  it("routes SVG images to invert, raster images to dim, and honors hash hints and user overrides", () => {
    clearMediaDarkOverrides();
    expect(isSvgAssetUrl("./assets/foc_hardware_topology.svg")).toBe(true);
    expect(isSvgAssetUrl("data:image/svg+xml;utf8,<svg/>")).toBe(true);
    expect(isSvgAssetUrl("./assets/scope.png")).toBe(false);

    expect(resolveImageDarkMode("./assets/foc_hardware_topology.svg")).toBe("invert");
    expect(resolveImageDarkMode("./assets/foc_hardware_topology.svg#no-invert")).toBe("original");
    expect(resolveImageDarkMode("./assets/scope.png")).toBe("dim");
    expect(resolveImageDarkMode("./assets/schematic.png#invert")).toBe("invert");

    const key = makeMediaAdaptKey("docs/03.md", "img:./assets/foc_hardware_topology.svg");
    const spy = vi.fn();
    const unsub = subscribeMediaDarkAdapt(spy);

    setMediaDarkOverride(key, "original");
    expect(getMediaDarkOverride(key)).toBe("original");
    expect(resolveImageDarkMode("./assets/foc_hardware_topology.svg", undefined, getMediaDarkOverride(key))).toBe(
      "original"
    );
    expect(spy).toHaveBeenCalledWith(key);

    unsub();
    clearMediaDarkOverrides();
  });

  it("parses GitHub-compatible theme visibility fragments and keeps native dark variants un-inverted", () => {
    expect(resolveImageThemeVisibility("assets/arch.svg#gh-dark-mode-only")).toBe("dark-only");
    expect(resolveImageThemeVisibility("assets/arch.svg#gh-light-mode-only")).toBe("light-only");
    expect(resolveImageThemeVisibility("assets/arch.svg#dark-only")).toBe("dark-only");
    expect(resolveImageThemeVisibility("assets/arch.svg#light-only")).toBe("light-only");
    expect(resolveImageThemeVisibility("assets/arch.svg#GH-Dark-Mode-Only&foo=1")).toBe("dark-only");
    expect(resolveImageThemeVisibility("assets/arch.svg#no-invert")).toBeNull();
    expect(resolveImageThemeVisibility("assets/arch.svg")).toBeNull();

    expect(hashDarkHint("assets/arch_dark.svg#gh-dark-mode-only")).toBe("original");
    expect(resolveImageDarkMode("assets/arch_dark.svg#gh-dark-mode-only")).toBe("original");
    expect(resolveImageDarkMode("assets/arch.svg", undefined, undefined, true)).toBe("original");
    // Explicit manual override still wins over auto native-dark default
    expect(resolveImageDarkMode("assets/arch.svg", undefined, "invert", true)).toBe("invert");
  });

  it("derives sibling suffix candidates across neutral, _light/-light/.light, and _dark/-dark/.dark naming", () => {
    expect(deriveThemeVariantCandidates("assets/arch.svg")).toEqual({
      selfRole: "neutral",
      darkCandidates: ["assets/arch_dark.svg", "assets/arch-dark.svg", "assets/arch.dark.svg"],
      lightCandidates: [],
    });

    expect(deriveThemeVariantCandidates("../img/bus-light.png")).toEqual({
      selfRole: "light",
      darkCandidates: ["../img/bus-dark.png", "../img/bus_dark.png", "../img/bus.dark.png"],
      lightCandidates: [],
    });

    expect(deriveThemeVariantCandidates("img/bus.dark.SVG")).toEqual({
      selfRole: "dark",
      darkCandidates: [],
      lightCandidates: [
        "img/bus.light.SVG",
        "img/bus_light.SVG",
        "img/bus-light.SVG",
        "img/bus.SVG",
      ],
    });

    expect(deriveThemeVariantCandidates("https://example.com/arch.svg")).toBeNull();
    expect(deriveThemeVariantCandidates("datasheets/stm32.pdf")).toBeNull();

    expect(shouldSkipAutoVariantProbe("assets/arch.svg")).toBe(false);
    expect(shouldSkipAutoVariantProbe("assets/arch.svg#gh-light-mode-only")).toBe(true);
    expect(shouldSkipAutoVariantProbe("assets/arch.svg#gh-dark-mode-only")).toBe(true);
    expect(shouldSkipAutoVariantProbe("assets/arch.svg#no-invert")).toBe(true);
    expect(shouldSkipAutoVariantProbe("https://example.com/arch.svg")).toBe(true);
    expect(shouldSkipAutoVariantProbe("data:image/svg+xml;utf8,<svg/>")).toBe(true);
  });
});
