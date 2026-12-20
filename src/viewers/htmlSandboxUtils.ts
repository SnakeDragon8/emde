import type { ThemeMode } from "@/types/emde";
import {
  shouldAutoAdaptSandboxInDark,
  type MediaDarkOverride,
  type SandboxDarkMode,
} from "@/utils/darkMediaAdapt";

export interface BuiltSandboxDoc {
  srcdoc: string;
  nonce: string;
  blockedExternalUrls: string[];
  /** Effective dark-mode presentation for this sandbox ("native" in light/sepia or theme-aware dark). */
  darkAdapt: SandboxDarkMode;
  /** True when this HTML/SVG hardcodes light-only colors and benefits from dark-mode adaptation. */
  autoDarkCandidate: boolean;
}

const EXTERNAL_TAG_RE =
  /<(script|link)\b[^>]*\b(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>(?:<\/script>)?/gi;

const HAS_CJK_SANS_RE =
  /(?:HarmonyOS Sans|Noto Sans SC|Source Han Sans|PingFang SC|Hiragino Sans GB|Microsoft YaHei|WenQuanYi)/i;
// Unquoted ASCII CSS <ident> sequences work safely inside <style>, style="...", style='...', and SVG attributes.
const CJK_FALLBACK_IDENT =
  "HarmonyOS Sans SC, Noto Sans SC, PingFang SC, Microsoft YaHei UI";

function injectCjkBeforeMonospace(css: string): string {
  return css.replace(
    /(font-family\s*:\s*)([^;}\n]+?\bmonospace\b)/gi,
    (full, prefix: string, value: string) => {
      if (HAS_CJK_SANS_RE.test(value)) return full;
      return `${prefix}${value.replace(/\bmonospace\b/i, `${CJK_FALLBACK_IDENT}, monospace`)}`;
    }
  );
}

/**
 * Prevent Windows WebView2 from falling back to jagged SimSun (新宋体) whenever
 * an HTML/SVG snippet declares `font-family: ..., monospace` without a CJK sans fallback.
 */
export function patchSandboxMonospaceCjkFallback(html: string): string {
  // 1) <style>...</style> blocks
  let out = html.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_full, open: string, body: string, close: string) =>
      `${open}${injectCjkBeforeMonospace(body)}${close}`
  );
  // 2) Inline style="..." and style='...' attributes
  out = out.replace(
    /(style\s*=\s*")([^"]*)(")/gi,
    (_full, open: string, body: string, close: string) =>
      `${open}${injectCjkBeforeMonospace(body)}${close}`
  );
  out = out.replace(
    /(style\s*=\s*')([^']*)(')/gi,
    (_full, open: string, body: string, close: string) =>
      `${open}${injectCjkBeforeMonospace(body)}${close}`
  );
  // 3) SVG font-family="..." / font-family='...' attributes
  out = out.replace(
    /(font-family\s*=\s*)(["'])([^"']*?\bmonospace\b[^"']*)\2/gi,
    (full, prefix: string, q: string, value: string) => {
      if (HAS_CJK_SANS_RE.test(value)) return full;
      return `${prefix}${q}${value.replace(/\bmonospace\b/i, `${CJK_FALLBACK_IDENT}, monospace`)}${q}`;
    }
  );
  return out;
}

export function buildSandboxedSrcdoc(
  rawHtml: string,
  lang: "html" | "svg",
  theme: ThemeMode,
  darkOverride?: MediaDarkOverride
): BuiltSandboxDoc {
  const nonce = `emde_${Math.random().toString(36).slice(2, 10)}`;
  const blockedExternalUrls: string[] = [];

  const sanitized = patchSandboxMonospaceCjkFallback(
    rawHtml.replace(EXTERNAL_TAG_RE, (_full, _tag, url: string) => {
      blockedExternalUrls.push(url);
      return `<!-- blocked: ${url} -->`;
    })
  );

  const autoDarkCandidate = shouldAutoAdaptSandboxInDark(sanitized, lang);
  let darkAdapt: SandboxDarkMode = "native";
  if (theme === "dark") {
    if (darkOverride === "invert") darkAdapt = "invert";
    else if (darkOverride === "original") darkAdapt = "original";
    else darkAdapt = autoDarkCandidate ? "invert" : "native";
  }

  // Light-only external HTML/SVG needs a light base canvas so either:
  // - `invert` cleanly maps white paper -> dark surface and black ink -> light ink, or
  // - `original` preserves full legibility of dark text instead of black-on-black.
  const useLightBaseInDark =
    theme === "dark" &&
    (darkAdapt === "invert" || (darkAdapt === "original" && autoDarkCandidate));
  const effectivePalette: ThemeMode = useLightBaseInDark ? "light" : theme;

  const themeVars =
    effectivePalette === "dark"
      ? `--emde-bg:#121419;--emde-surface:#171a22;--emde-fg:#dfe3ec;--emde-muted:#7f8798;--emde-border:#232834;--emde-accent:#58a6ff;`
      : effectivePalette === "sepia"
      ? `--emde-bg:#f8f4ec;--emde-surface:#f0e9dc;--emde-fg:#2c261f;--emde-muted:#7a6f60;--emde-border:#e2d9c8;--emde-accent:#2c5d8f;`
      : `--emde-bg:#fcfcfd;--emde-surface:#f5f7fa;--emde-fg:#1d2430;--emde-muted:#6e7787;--emde-border:#e6e8ee;--emde-accent:#2563eb;`;

  const colorScheme = effectivePalette === "dark" ? "dark" : "light";
  const baseBg = darkAdapt === "invert" ? "#ffffff" : "var(--emde-bg)";

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none';">`;

  const darkSmoothing =
    effectivePalette === "dark" ? "-webkit-font-smoothing: antialiased;" : "";

  const themeStyle = `<style data-emde-injected="true">
:root {
  color-scheme: ${colorScheme};
  ${themeVars}
  --emde-font-sans: "HarmonyOS Sans SC", "Noto Sans SC", "PingFang SC", "Segoe UI Variable Text", "Microsoft YaHei UI", system-ui, sans-serif;
  --emde-font-mono: "JetBrains Mono", "JetBrainsMono NF", "Cascadia Code", Consolas, "HarmonyOS Sans SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", monospace;
}
html, body {
  margin: 0;
  padding: 0;
  background: ${baseBg};
  color: var(--emde-fg);
  font-family: var(--emde-font-sans);
  text-rendering: optimizeLegibility;
  ${darkSmoothing}
  overflow-x: auto;
}
button, input, select, textarea {
  color: inherit;
  font-family: inherit;
}
svg { max-width: 100%; height: auto; }
</style>`;

  const resizeScript = `<script data-emde-injected="true">
(function(){
  var NONCE = ${JSON.stringify(nonce)};
  function report(){
    var h = Math.max(
      document.body ? document.body.scrollHeight : 0,
      72
    );
    window.parent.postMessage({ type: "emde-sandbox-height", nonce: NONCE, height: Math.min(h + 6, 1200) }, "*");
  }
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(report).observe(document.documentElement);
  }
  window.addEventListener("load", report);
  setTimeout(report, 60);
  setTimeout(report, 260);
})();
</script>`;

  let srcdoc: string;
  if (lang === "svg" && !/<html[\s>]/i.test(sanitized)) {
    srcdoc = `<!doctype html><html data-emde-theme="${effectivePalette}"><head><meta charset="utf-8">${cspMeta}${themeStyle}</head><body style="padding:12px;display:flex;justify-content:center;">${sanitized}${resizeScript}</body></html>`;
  } else if (/<head[\s>]/i.test(sanitized)) {
    srcdoc = sanitized
      .replace(/<head([\s>])/i, `<head$1${cspMeta}${themeStyle}`)
      .replace(/<\/body>/i, `${resizeScript}</body>`);
    if (!srcdoc.includes(nonce)) {
      srcdoc += resizeScript;
    }
  } else {
    srcdoc = `<!doctype html><html data-emde-theme="${effectivePalette}"><head><meta charset="utf-8">${cspMeta}${themeStyle}</head><body>${sanitized}${resizeScript}</body></html>`;
  }

  return { srcdoc, nonce, blockedExternalUrls, darkAdapt, autoDarkCandidate };
}

export async function generateStaticFallbackPng(
  rawHtml: string,
  lang: "html" | "svg",
  title: string
): Promise<string | null> {
  try {
    const canvas = document.createElement("canvas");
    const width = 800;
    const height = 420;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    if (lang === "svg" && /<svg[\s>]/i.test(rawHtml)) {
      const svgMatch = rawHtml.match(/<svg[\s\S]*?<\/svg>/i);
      if (svgMatch) {
        const blob = new Blob([svgMatch[0]], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = reject;
            el.src = url;
          });
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, width, height);
          const scale = Math.min((width - 40) / (img.width || 400), (height - 40) / (img.height || 300), 1);
          const drawW = (img.width || 400) * scale;
          const drawH = (img.height || 300) * scale;
          ctx.drawImage(img, (width - drawW) / 2, (height - drawH) / 2, drawW, drawH);
          return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
        } catch {
          // Fall through to clean preview card
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    }

    ctx.fillStyle = "#fcfcfd";
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = "#e6e8ee";
    ctx.lineWidth = 2;
    ctx.strokeRect(16, 16, width - 32, height - 32);

    ctx.fillStyle = "#1d2430";
    ctx.font = "600 22px sans-serif";
    ctx.fillText(title || "Diagram", 44, 72);

    const textPreview = rawHtml
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 260);

    ctx.fillStyle = "#4b5563";
    ctx.font = "15px sans-serif";
    const words = textPreview.match(/.{1,44}/g) || [];
    words.slice(0, 7).forEach((line, idx) => {
      ctx.fillText(line, 44, 128 + idx * 30);
    });

    return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  } catch {
    return null;
  }
}
