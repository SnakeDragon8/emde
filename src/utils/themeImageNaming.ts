/**
 * Pure dual-theme image filename & fragment pairing utilities.
 *
 * Zero DOM/Tauri/bridge dependencies so both the desktop app (`src/`) and the
 * offline single-file HTML viewer (`packages/viewer/`) share the exact same rules.
 */

import { hashDarkHint, resolveImageThemeVisibility } from "./darkMediaAdapt";

export const THEME_IMAGE_EXT_RE = /^(.*?)(\.(?:svg|png|webp|jpe?g|avif|gif))$/i;
const LIGHT_SUFFIX_RE = /^(.+)([._-])light$/i;
const DARK_SUFFIX_RE = /^(.+)([._-])dark$/i;
const EXTERNAL_URL_RE = /^(?:https?:|data:|blob:)/i;

export interface ThemeVariantCandidateSpec {
  selfRole: "light" | "dark" | "neutral";
  darkCandidates: string[];
  lightCandidates: string[];
}

/**
 * Derive sibling dark/light candidate paths for a Markdown image path (preserving extension case).
 * Shared in logic with Rust HTML export (`src-tauri/src/hw_service.rs`).
 */
export function deriveThemeVariantCandidates(baseSrc: string): ThemeVariantCandidateSpec | null {
  const clean = baseSrc.split("#", 1)[0].split("?", 1)[0];
  if (!clean || EXTERNAL_URL_RE.test(clean)) return null;
  const extMatch = clean.match(THEME_IMAGE_EXT_RE);
  if (!extMatch) return null;

  const stem = extMatch[1];
  const ext = extMatch[2];
  if (!stem || stem.endsWith("/") || stem.endsWith("\\")) return null;

  const slashIdx = Math.max(stem.lastIndexOf("/"), stem.lastIndexOf("\\"));
  const dirPart = slashIdx >= 0 ? stem.slice(0, slashIdx + 1) : "";
  const fileStem = slashIdx >= 0 ? stem.slice(slashIdx + 1) : stem;

  const lightMatch = fileStem.match(LIGHT_SUFFIX_RE);
  if (lightMatch) {
    const [, prefix, sep] = lightMatch;
    const seps = [sep, "_", "-", "."].filter((v, idx, arr) => arr.indexOf(v) === idx);
    return {
      selfRole: "light",
      darkCandidates: seps.map((s) => `${dirPart}${prefix}${s}dark${ext}`),
      lightCandidates: [],
    };
  }

  const darkMatch = fileStem.match(DARK_SUFFIX_RE);
  if (darkMatch) {
    const [, prefix, sep] = darkMatch;
    const seps = [sep, "_", "-", "."].filter((v, idx, arr) => arr.indexOf(v) === idx);
    return {
      selfRole: "dark",
      darkCandidates: [],
      lightCandidates: [
        ...seps.map((s) => `${dirPart}${prefix}${s}light${ext}`),
        `${dirPart}${prefix}${ext}`,
      ],
    };
  }

  return {
    selfRole: "neutral",
    darkCandidates: [
      `${dirPart}${fileStem}_dark${ext}`,
      `${dirPart}${fileStem}-dark${ext}`,
      `${dirPart}${fileStem}.dark${ext}`,
    ],
    lightCandidates: [],
  };
}

/** Whether `rawSrc` should skip automatic sibling suffix probing (explicit fragment or external URL). */
export function shouldSkipAutoVariantProbe(rawSrc: string): boolean {
  if (!rawSrc || EXTERNAL_URL_RE.test(rawSrc.trim())) return true;
  if (resolveImageThemeVisibility(rawSrc) !== null) return true;
  if (hashDarkHint(rawSrc) !== null) return true;
  return false;
}
