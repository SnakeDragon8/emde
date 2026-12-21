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
});
