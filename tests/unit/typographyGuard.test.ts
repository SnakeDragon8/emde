import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const CSS_DIRS = [path.join(ROOT, "src/styles"), path.join(ROOT, "src/themes")];
const MIN_FONT_PX = 11.5;

function collectCssFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".css"))
    .map((f) => path.join(dir, f));
}

describe("Typography & Monospace Guardrails", () => {
  it("enforces >= 11.5px font-size floor across all stylesheets (zero ant-text)", () => {
    const violations: string[] = [];
    for (const dir of CSS_DIRS) {
      for (const file of collectCssFiles(dir)) {
        const rel = path.relative(ROOT, file);
        const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
        lines.forEach((line, idx) => {
          const m = line.match(/font-size\s*:\s*([0-9.]+)px/);
          if (m) {
            const px = Number.parseFloat(m[1]);
            if (px < MIN_FONT_PX) {
              violations.push(`${rel}:${idx + 1} -> ${line.trim()} (< ${MIN_FONT_PX}px)`);
            }
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it("limits code and keyword weights in every theme including print", () => {
    for (const theme of ["light", "sepia", "dark", "print"]) {
      const css = fs.readFileSync(path.join(ROOT, "src/themes", theme + ".css"), "utf8");
      for (const name of ["font", "kw"]) {
        const weight = css.match(new RegExp("--emde-code-" + name + "-weight:\\s*(\\d+)"));
        expect(Number(weight?.[1]), theme + " " + name).toBeLessThanOrEqual(500);
      }
    }
  });

  it("globally locks code, pre, kbd to --emde-font-mono in base.css to prevent SimSun fallback", () => {
    const baseCss = fs.readFileSync(path.join(ROOT, "src/styles/base.css"), "utf8");
    expect(baseCss).toMatch(/code,\s*pre,\s*kbd\s*\{[\s\S]*?font-family:\s*var\(--emde-font-mono\)/);
  });

  it("keeps --emde-inline-code-bg translucent in interactive themes so continuous selection ribbons never punch holes", () => {
    for (const themeFile of ["light.css", "dark.css", "sepia.css"]) {
      const css = fs.readFileSync(path.join(ROOT, "src/themes", themeFile), "utf8");
      const m = css.match(/--emde-inline-code-bg\s*:\s*([^;]+);/);
      expect(m, `${themeFile} should define --emde-inline-code-bg`).toBeTruthy();
      const val = m![1].trim();
      expect(val, `${themeFile} --emde-inline-code-bg must be translucent (rgba/hsla/color-mix), got ${val}`).toMatch(
        /^(rgba|hsla|color-mix)\(/i
      );
    }
  });

  it("bundles real JetBrains Mono 600 weight and bans faux-bold inline code or 800-weight heading escalation", () => {
    const mainTsx = fs.readFileSync(path.join(ROOT, "src/main.tsx"), "utf8");
    expect(mainTsx).toContain("@fontsource/jetbrains-mono/latin-600.css");

    const editorCss = fs.readFileSync(path.join(ROOT, "src/styles/editor.css"), "utf8");
    expect(editorCss).toContain("font-synthesis-weight: none;");
    expect(editorCss).not.toMatch(/font-weight:\s*800/);
    expect(editorCss).toMatch(/\.ProseMirror h5\s*\{/);
    expect(editorCss).toMatch(/\.ProseMirror h6\s*\{/);
  });

  it("keeps dark theme neutral charcoal with crisp ClearType smoothing and borderless inline code", () => {
    const darkCss = fs.readFileSync(path.join(ROOT, "src/themes/dark.css"), "utf8");
    const bgHex = darkCss.match(/--emde-bg\s*:\s*(#[0-9a-fA-F]{6})\s*;/)?.[1];
    const fgHex = darkCss.match(/--emde-fg\s*:\s*(#[0-9a-fA-F]{6})\s*;/)?.[1];
    expect(bgHex).toBeTruthy();
    expect(fgHex).toBeTruthy();

    const rgb = (hex: string) => hex.slice(1).match(/../g)!.map((p) => parseInt(p, 16));
    const [br, bg, bb] = rgb(bgHex!);
    // Guard against blue-cast dark canvas ("黑蓝"): B channel stays within 4 units of R/G
    expect(bb - Math.min(br, bg)).toBeLessThanOrEqual(4);

    const relLum = (hex: string) => {
      const [r, g, b] = rgb(hex)
        .map((v) => v / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (relLum(fgHex!) + 0.05) / (relLum(bgHex!) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(10.0);
    expect(darkCss).toMatch(/--emde-inline-code-border\s*:\s*transparent\s*;/);

    for (const dir of CSS_DIRS) {
      for (const file of collectCssFiles(dir)) {
        const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
        expect(css, `${path.relative(ROOT, file)} must not force grayscale antialiased smoothing`).not.toMatch(
          /-webkit-font-smoothing\s*:\s*antialiased/
        );
      }
    }

    const mainTsx = fs.readFileSync(path.join(ROOT, "src/main.tsx"), "utf8");
    const mathViewTs = fs.readFileSync(path.join(ROOT, "src/viewers/MathNodeView.ts"), "utf8");
    expect(mainTsx).not.toContain("@fontsource/ibm-plex-sans/");
    expect(mathViewTs).toContain("@fontsource/ibm-plex-sans/latin-400-italic.css");
    expect(mathViewTs).toContain("@fontsource/ibm-plex-sans/latin-600.css");
  });

  it("keeps classic fine-grid tables stripe-free with unified neutral hover tokens across all themes", () => {
    for (const themeFile of ["light.css", "dark.css", "sepia.css"]) {
      const css = fs.readFileSync(path.join(ROOT, "src/themes", themeFile), "utf8");
      expect(css, `${themeFile} should disable zebra stripes`).toMatch(/--emde-table-stripe-bg\s*:\s*transparent\s*;/);
      expect(css, `${themeFile} should define --emde-table-head-hover-bg`).toMatch(/--emde-table-head-hover-bg\s*:/);
      const hoverMatch = css.match(/--emde-table-hover-bg\s*:\s*rgba\(\s*(\d+),\s*(\d+),\s*(\d+),/);
      expect(hoverMatch, `${themeFile} --emde-table-hover-bg should be translucent rgba`).toBeTruthy();
      const [r, g, b] = [Number(hoverMatch![1]), Number(hoverMatch![2]), Number(hoverMatch![3])];
      expect(Math.max(r, g, b) - Math.min(r, g, b), `${themeFile} table hover must be neutral (no blue cast)`).toBeLessThanOrEqual(4);
    }
  });

  it("keeps scrollbars always visible across all themes and avoids content-visibility scroll flicker on blocks", () => {
    const baseCss = fs.readFileSync(path.join(ROOT, "src/styles/base.css"), "utf8");
    const thumbMatch = baseCss.match(/::-webkit-scrollbar-thumb\s*\{([\s\S]*?)\}/);
    expect(thumbMatch).toBeTruthy();
    expect(thumbMatch![1]).not.toMatch(/background\s*:\s*transparent\s*;/);
    expect(thumbMatch![1]).toContain("--emde-scrollbar-thumb");

    for (const themeFile of ["light.css", "dark.css", "sepia.css"]) {
      const css = fs.readFileSync(path.join(ROOT, "src/themes", themeFile), "utf8");
      expect(css, `${themeFile} should define --emde-scrollbar-thumb`).toContain("--emde-scrollbar-thumb:");
    }

    const codeblockCss = fs.readFileSync(path.join(ROOT, "src/styles/codeblock.css"), "utf8");
    const viewersCss = fs.readFileSync(path.join(ROOT, "src/styles/viewers.css"), "utf8");
    expect(codeblockCss).not.toMatch(/content-visibility\s*:\s*auto/);
    expect(viewersCss).not.toMatch(/content-visibility\s*:\s*auto/);
  });
});
