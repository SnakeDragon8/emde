/**
 * Dark-mode adaptation helpers for Markdown images and offline HTML/SVG sandboxes.
 *
 * Keeps all overrides purely in-session (never mutates Markdown source) and
 * notifies mounted NodeViews / Lightbox in sync.
 */

export type MediaDarkOverride = "invert" | "original";
export type ImageDarkMode = "invert" | "dim" | "original";
export type SandboxDarkMode = "native" | "invert" | "original";
export type ImageThemeVisibility = "dark-only" | "light-only" | null;

const overrides = new Map<string, MediaDarkOverride>();
const listeners = new Set<(key: string) => void>();

export function makeMediaAdaptKey(docKey: string | null | undefined, id: string): string {
  return `${docKey || ""}\0${id}`;
}

export function getMediaDarkOverride(key: string): MediaDarkOverride | undefined {
  return overrides.get(key);
}

export function setMediaDarkOverride(key: string, mode: MediaDarkOverride | null): void {
  if (mode === null) {
    if (!overrides.has(key)) return;
    overrides.delete(key);
  } else {
    if (overrides.get(key) === mode) return;
    overrides.set(key, mode);
  }
  for (const fn of listeners) fn(key);
}

export function clearMediaDarkOverrides(): void {
  if (overrides.size === 0) return;
  const keys = Array.from(overrides.keys());
  overrides.clear();
  for (const k of keys) {
    for (const fn of listeners) fn(k);
  }
}

export function subscribeMediaDarkAdapt(listener: (key: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Detect whether a Markdown image URL points to an SVG asset. */
export function isSvgAssetUrl(rawSrc: string, resolvedSrc?: string): boolean {
  for (const candidate of [rawSrc, resolvedSrc]) {
    if (!candidate) continue;
    const trimmed = candidate.trim().toLowerCase();
    if (trimmed.startsWith("data:image/svg+xml")) return true;
    const cleanPath = trimmed.split(/[?#]/, 1)[0];
    if (cleanPath.endsWith(".svg")) return true;
  }
  return false;
}

function parseFragmentTokens(rawSrc: string): string[] {
  const hashIdx = rawSrc.indexOf("#");
  if (hashIdx < 0) return [];
  const raw = rawSrc.slice(hashIdx + 1).trim().toLowerCase();
  if (!raw) return [];
  return raw
    .split("&")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Resolve GitHub-compatible theme-visibility URL fragments:
 * - `#gh-dark-mode-only` / `#dark-only`  -> shown only in Dark theme (hidden in Light/Sepia/Print)
 * - `#gh-light-mode-only` / `#light-only` -> shown in Light/Sepia and Print PDF (hidden in Dark)
 */
export function resolveImageThemeVisibility(rawSrc: string): ImageThemeVisibility {
  const tokens = parseFragmentTokens(rawSrc);
  if (tokens.includes("gh-dark-mode-only") || tokens.includes("dark-only")) {
    return "dark-only";
  }
  if (tokens.includes("gh-light-mode-only") || tokens.includes("light-only")) {
    return "light-only";
  }
  return null;
}

/** Resolve explicit URL hash override hints such as `#no-invert`, `#original`, `#invert`. */
export function hashDarkHint(rawSrc: string): MediaDarkOverride | null {
  const tokens = parseFragmentTokens(rawSrc);
  if (tokens.length === 0) return null;
  if (
    tokens.includes("no-invert") ||
    tokens.includes("original") ||
    tokens.includes("light") ||
    tokens.includes("gh-dark-mode-only") ||
    tokens.includes("dark-only")
  ) {
    return "original";
  }
  if (tokens.includes("invert") || tokens.includes("dark-adapt")) {
    return "invert";
  }
  return null;
}

/** Compute effective dark-theme rendering mode for a Markdown `<img>`. */
export function resolveImageDarkMode(
  rawSrc: string,
  resolvedSrc?: string,
  override?: MediaDarkOverride,
  hasNativeDarkVariant = false
): ImageDarkMode {
  if (override) return override;
  if (hasNativeDarkVariant) return "original";
  const hint = hashDarkHint(rawSrc);
  if (hint) return hint;
  return isSvgAssetUrl(rawSrc, resolvedSrc) ? "invert" : "dim";
}

/** Parse a CSS hex or rgb() color string to relative luminance [0, 1], or null if unrecognized. */
export function parseCssColorLuminance(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  if (s === "white") return 1;
  if (s === "black") return 0;

  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hex) {
    const h = hex[1];
    let r: number;
    let g: number;
    let b: number;
    if (h.length === 3) {
      r = parseInt(h[0] + h[0], 16);
      g = parseInt(h[1] + h[1], 16);
      b = parseInt(h[2] + h[2], 16);
    } else {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
    }
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  const rgb = s.match(/^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/);
  if (rgb) {
    if (rgb[4] !== undefined && Number(rgb[4]) < 0.35) return null;
    const r = Math.min(255, Number(rgb[1]));
    const g = Math.min(255, Number(rgb[2]));
    const b = Math.min(255, Number(rgb[3]));
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  return null;
}

/** Returns true if HTML/SVG source natively adapts to EMDE or dark theme variables. */
export function isSandboxThemeAware(rawHtml: string): boolean {
  if (/--emde-(?:bg|fg|surface|muted|border|accent)\b/i.test(rawHtml)) return true;
  if (/prefers-color-scheme\s*:\s*dark/i.test(rawHtml)) return true;
  if (/data-(?:emde-)?theme\s*=\s*["']?dark/i.test(rawHtml)) return true;
  return false;
}

/** Extract explicit root canvas background luminance from html/body CSS or root SVG rect fill. */
function detectRootCanvasLuminance(rawHtml: string, lang: "html" | "svg"): number | null {
  if (lang === "svg") {
    // Look at the first full-canvas <rect ... fill="..."> if present
    const rectMatch = rawHtml.match(/<rect\b[^>]*\bfill\s*=\s*["']([^"']+)["'][^>]*>/i);
    if (rectMatch) {
      const lum = parseCssColorLuminance(rectMatch[1]);
      if (lum !== null) return lum;
    }
    const svgBg = rawHtml.match(/<svg\b[^>]*style\s*=\s*["'][^"']*background(?:-color)?\s*:\s*([^;"']+)/i);
    if (svgBg) {
      const lum = parseCssColorLuminance(svgBg[1]);
      if (lum !== null) return lum;
    }
    return null;
  }

  // Check body/html CSS block background declarations
  const bodyRuleRe = /(?:^|[}\s,])(?:html|body)\s*\{([^}]*)\}/gi;
  let match: RegExpExecArray | null;
  while ((match = bodyRuleRe.exec(rawHtml)) !== null) {
    const bg = match[1].match(/background(?:-color)?\s*:\s*([^;!}]+)/i);
    if (bg) {
      const token = bg[1].trim().split(/\s+/)[0];
      const lum = parseCssColorLuminance(token);
      if (lum !== null) return lum;
    }
  }

  // Check inline style on <body> or root wrapper <div>
  const inlineBody = rawHtml.match(/<(?:body|html)\b[^>]*style\s*=\s*["'][^"']*background(?:-color)?\s*:\s*([^;"']+)/i);
  if (inlineBody) {
    const token = inlineBody[1].trim().split(/\s+/)[0];
    const lum = parseCssColorLuminance(token);
    if (lum !== null) return lum;
  }

  return null;
}

/** Detect whether an external HTML/SVG snippet hardcodes light-only colors and benefits from dark inversion. */
export function shouldAutoAdaptSandboxInDark(rawHtml: string, lang: "html" | "svg"): boolean {
  if (isSandboxThemeAware(rawHtml)) return false;

  const rootLum = detectRootCanvasLuminance(rawHtml, lang);
  if (rootLum !== null) {
    // Already explicitly dark canvas -> keep native
    if (rootLum < 0.32) return false;
    // Explicitly light canvas (#fff, #f8fafc, etc.) -> auto adapt
    if (rootLum > 0.65) return true;
  }

  if (lang === "svg") {
    // Standalone SVGs without an explicit dark background almost always draw dark strokes/text for white paper
    return true;
  }

  // Check for explicit light backgrounds or dark text colors hardcoded in CSS / inline styles
  const bgRe = /background(?:-color)?\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]+\)|white)\b/gi;
  let lightBgCount = 0;
  let darkBgCount = 0;
  let m: RegExpExecArray | null;
  while ((m = bgRe.exec(rawHtml)) !== null) {
    const lum = parseCssColorLuminance(m[1]);
    if (lum === null) continue;
    if (lum > 0.72) lightBgCount++;
    else if (lum < 0.28) darkBgCount++;
  }
  if (lightBgCount > 0 && lightBgCount >= darkBgCount) return true;
  if (darkBgCount > 0 && lightBgCount === 0) return false;

  // No explicit light/dark background, but author hardcoded dark text (e.g. color: #1e293b / #333 / #000)
  const fgRe = /(?:^|[;{\s])color\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]+\)|black)\b/gi;
  while ((m = fgRe.exec(rawHtml)) !== null) {
    const lum = parseCssColorLuminance(m[1]);
    if (lum !== null && lum < 0.35) return true;
  }

  return false;
}
