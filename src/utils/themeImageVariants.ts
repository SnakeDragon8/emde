/**
 * Automatic dual-theme image variant discovery & print-light coordinator.
 *
 * Supports two zero-lock-in conventions seamlessly:
 * 1. GitHub-standard `#gh-dark-mode-only` / `#gh-light-mode-only` (handled via CSS + `resolveImageThemeVisibility`)
 * 2. Automatic sibling suffix pairing from a single Markdown image line:
 *    - `arch.svg`       -> pairs with `arch_dark.svg` / `arch-dark.svg` / `arch.dark.svg` in Dark theme
 *    - `arch_light.svg` -> pairs with `arch_dark.svg` (and `-light`/`-dark`, `.light`/`.dark`)
 *    - `arch_dark.svg`  -> pairs with `arch_light.svg` / `arch.svg` in Light, Sepia, and Print PDF
 */

import { bridge } from "@/services/bridge";
import type { ThemeMode } from "@/types/emde";
import { isAbsolutePath, resolveRelativePath } from "@/utils/path";
import {
  THEME_IMAGE_EXT_RE,
  deriveThemeVariantCandidates,
  shouldSkipAutoVariantProbe,
  type ThemeVariantCandidateSpec,
} from "./themeImageNaming";

export { deriveThemeVariantCandidates, shouldSkipAutoVariantProbe, type ThemeVariantCandidateSpec };

export interface ResolvedThemeImagePair {
  /** Base relative/original src for Light, Sepia, and Print PDF */
  lightSrc: string;
  /** Base relative/original src for Dark theme (or null if no native dark asset exists) */
  darkSrc: string | null;
  /** True when a dedicated native dark image exists (either matched sibling or paired `_dark` self) */
  hasNativeDark: boolean;
}

/* ==================== Workspace-Namespaced Probe Cache ==================== */

const MAX_CACHE_ENTRIES = 256;
let cacheNamespace = "";
let cacheEpoch = 0;
const variantCache = new Map<string, ResolvedThemeImagePair>();
const pendingProbes = new Map<string, Promise<ResolvedThemeImagePair>>();
const nativeDarkFlags = new Map<string, boolean>();

export function setNativeDarkVariantFlag(adaptKey: string, hasNativeDark: boolean): void {
  if (!adaptKey) return;
  if (hasNativeDark) {
    nativeDarkFlags.set(adaptKey, true);
  } else {
    nativeDarkFlags.delete(adaptKey);
  }
}

export function isNativeDarkVariantActive(adaptKey: string | undefined): boolean {
  return Boolean(adaptKey && nativeDarkFlags.get(adaptKey));
}

interface ThemeImageController {
  onEnvironmentChange: (theme: ThemeMode, printing: boolean) => void;
  onCacheInvalidated: () => void;
  prepareLightForPrint: () => Promise<void>;
}

const activeControllers = new Set<ThemeImageController>();
let themeObserver: MutationObserver | null = null;
let isPrintingMode = false;

function readDocumentTheme(): ThemeMode {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark" || attr === "sepia" || attr === "light") return attr;
  return "light";
}

function broadcastEnvironment(): void {
  const theme = readDocumentTheme();
  for (const ctrl of activeControllers) {
    ctrl.onEnvironmentChange(theme, isPrintingMode);
  }
}

function ensureThemeObserver(): void {
  if (themeObserver || typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return;
  }
  themeObserver = new MutationObserver(() => {
    broadcastEnvironment();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
}

function maybeStopThemeObserver(): void {
  if (activeControllers.size === 0 && themeObserver) {
    themeObserver.disconnect();
    themeObserver = null;
  }
}

export function registerThemeImageController(ctrl: ThemeImageController): () => void {
  activeControllers.add(ctrl);
  ensureThemeObserver();
  return () => {
    activeControllers.delete(ctrl);
    maybeStopThemeObserver();
  };
}

export function getEffectiveThemeImageState(): { theme: ThemeMode; printing: boolean } {
  return { theme: readDocumentTheme(), printing: isPrintingMode };
}

export function setThemeImagesPrintMode(printing: boolean): void {
  if (isPrintingMode === printing) return;
  isPrintingMode = printing;
  broadcastEnvironment();
}

/**
 * Switch all suffix-paired dark images back to their light/print asset and wait briefly
 * for image decode so Chromium/WebView2 PDF print captures crisp light diagrams.
 */
export async function preparePrintThemeImages(): Promise<void> {
  isPrintingMode = true;
  broadcastEnvironment();
  if (activeControllers.size === 0) return;
  const tasks = Array.from(activeControllers).map((c) =>
    c.prepareLightForPrint().catch(() => undefined)
  );
  await Promise.race([
    Promise.all(tasks),
    new Promise<void>((resolve) => window.setTimeout(resolve, 450)),
  ]);
}

function makeCacheKey(docPath: string | null, baseSrc: string): string {
  const rel = resolveRelativePath(docPath, baseSrc);
  return `${cacheNamespace}\0${rel}`;
}

export function setThemeImageCacheNamespace(workspaceRoot: string | null | undefined): void {
  const next = workspaceRoot || "";
  if (next === cacheNamespace) return;
  cacheNamespace = next;
  cacheEpoch += 1;
  variantCache.clear();
  pendingProbes.clear();
  nativeDarkFlags.clear();
  for (const ctrl of activeControllers) {
    ctrl.onCacheInvalidated();
  }
}

export function invalidateThemeImageCache(changedPaths: readonly string[]): void {
  if (changedPaths.length === 0) return;
  const normalized = changedPaths
    .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase())
    .filter((p) => THEME_IMAGE_EXT_RE.test(p));
  if (normalized.length === 0) return;

  cacheEpoch += 1;
  // Evict entries in matching directories (a newly created `foo_dark.svg` affects cached `foo.svg`)
  const changedDirs = new Set(
    normalized.map((p) => {
      const idx = p.lastIndexOf("/");
      return idx >= 0 ? p.slice(0, idx + 1) : "";
    })
  );
  let evictedAny = false;
  for (const key of Array.from(variantCache.keys())) {
    const rel = (key.split("\0")[1] || "").toLowerCase();
    const idx = rel.lastIndexOf("/");
    const dir = idx >= 0 ? rel.slice(0, idx + 1) : "";
    if (changedDirs.has(dir)) {
      variantCache.delete(key);
      pendingProbes.delete(key);
      evictedAny = true;
    }
  }
  if (evictedAny) {
    for (const ctrl of activeControllers) {
      ctrl.onCacheInvalidated();
    }
  }
}

async function statCandidateExists(docPath: string | null, candidateSrc: string): Promise<boolean> {
  const rel = resolveRelativePath(docPath, candidateSrc);
  if (!rel || isAbsolutePath(rel)) return false;
  try {
    const st = await bridge.statFile(rel);
    return Boolean(st.exists);
  } catch {
    return false;
  }
}

/**
 * Probe workspace disk (cached per workspace namespace) for a dark/light sibling image pair.
 */
export function probeImageThemeVariants(
  docPath: string | null,
  rawSrc: string
): Promise<ResolvedThemeImagePair> {
  const baseSrc = rawSrc.split("#", 1)[0];
  const fallback: ResolvedThemeImagePair = {
    lightSrc: baseSrc,
    darkSrc: null,
    hasNativeDark: false,
  };
  if (shouldSkipAutoVariantProbe(rawSrc)) {
    return Promise.resolve(fallback);
  }
  const spec = deriveThemeVariantCandidates(baseSrc);
  if (!spec) {
    return Promise.resolve(fallback);
  }
  const relSelf = resolveRelativePath(docPath, baseSrc);
  if (!relSelf || isAbsolutePath(relSelf)) {
    return Promise.resolve(fallback);
  }

  const key = makeCacheKey(docPath, baseSrc);
  const cached = variantCache.get(key);
  if (cached) {
    return Promise.resolve(cached);
  }
  const inflight = pendingProbes.get(key);
  if (inflight) {
    return inflight;
  }

  const epochAtStart = cacheEpoch;
  const run = (async (): Promise<ResolvedThemeImagePair> => {
    let resolved: ResolvedThemeImagePair = fallback;
    if (spec.selfRole === "dark") {
      for (const cand of spec.lightCandidates) {
        if (await statCandidateExists(docPath, cand)) {
          resolved = {
            lightSrc: cand,
            darkSrc: baseSrc,
            hasNativeDark: true,
          };
          break;
        }
      }
    } else {
      for (const cand of spec.darkCandidates) {
        if (await statCandidateExists(docPath, cand)) {
          resolved = {
            lightSrc: baseSrc,
            darkSrc: cand,
            hasNativeDark: true,
          };
          break;
        }
      }
    }

    if (epochAtStart === cacheEpoch) {
      if (variantCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = variantCache.keys().next().value;
        if (oldest !== undefined) variantCache.delete(oldest);
      }
      variantCache.set(key, resolved);
    }
    return resolved;
  })().finally(() => {
    pendingProbes.delete(key);
  });

  pendingProbes.set(key, run);
  return run;
}
