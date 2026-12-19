export type ResolvedMarkdownLink =
  | { kind: "external"; url: string }
  | { kind: "anchor"; fragment: string }
  | { kind: "file"; relPath: string; fragment: string | null };

const EXTERNAL_SCHEME_RE = /^(?:https?:\/\/|mailto:)/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Normalizes a relative path against `baseDirParts`, returning `null` if it escapes root. */
function normalizeWorkspacePath(baseDirParts: string[], rel: string): string | null {
  const cleaned = rel.replace(/\\/g, "/");
  const isRootRelative = cleaned.startsWith("/");
  const stack = isRootRelative ? [] : [...baseDirParts];

  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length > 0 ? stack.join("/") : null;
}

/**
 * Classifies and resolves a Markdown `<a href="...">` target relative to `currentDocRelPath`.
 * - External safe schemes (`http://`, `https://`, `mailto:`) -> `{ kind: "external" }`
 * - Same-document `#fragment` -> `{ kind: "anchor" }`
 * - Workspace-relative file (with optional `#fragment`) -> `{ kind: "file" }`
 * - Unsafe schemes (`javascript:`, `data:`, `file:`) or workspace-escaping paths -> `null`
 */
export function resolveMarkdownLinkTarget(
  currentDocRelPath: string,
  rawHref: string
): ResolvedMarkdownLink | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  if (EXTERNAL_SCHEME_RE.test(trimmed)) {
    return { kind: "external", url: trimmed };
  }
  if (ANY_SCHEME_RE.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith("#")) {
    const fragment = safeDecode(trimmed.slice(1)).trim();
    return fragment ? { kind: "anchor", fragment } : null;
  }

  const hashIdx = trimmed.indexOf("#");
  const pathWithQuery = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const rawFrag = hashIdx >= 0 ? safeDecode(trimmed.slice(hashIdx + 1)).trim() : "";
  const queryIdx = pathWithQuery.indexOf("?");
  const rawPath = safeDecode(queryIdx >= 0 ? pathWithQuery.slice(0, queryIdx) : pathWithQuery).trim();
  if (!rawPath) {
    return rawFrag ? { kind: "anchor", fragment: rawFrag } : null;
  }

  const curParts = currentDocRelPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const baseDirParts = curParts.slice(0, -1);
  const relPath = normalizeWorkspacePath(baseDirParts, rawPath);
  if (!relPath) return null;

  return {
    kind: "file",
    relPath,
    fragment: rawFrag || null,
  };
}

/** Generates a GFM-compatible heading slug preserving CJK characters. */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Resolves a `#fragment` against an ordered list of headings (`{ pos, text }`). */
export function findHeadingPosByFragment(
  headings: ReadonlyArray<{ pos: number; text: string }>,
  fragment: string
): number | null {
  const raw = fragment.trim().toLowerCase();
  if (!raw || headings.length === 0) return null;
  const targetSlug = slugifyHeading(raw);

  // 1. Exact GFM slug match (including GitHub `-1`, `-2` duplicate suffix handling)
  const slugCounts = new Map<string, number>();
  for (const h of headings) {
    const base = slugifyHeading(h.text);
    const seen = slugCounts.get(base) ?? 0;
    slugCounts.set(base, seen + 1);
    const uniqueSlug = seen === 0 ? base : `${base}-${seen}`;
    if (uniqueSlug === raw || uniqueSlug === targetSlug || (seen === 0 && base === targetSlug)) {
      return h.pos;
    }
  }

  // 2. Exact case-insensitive raw heading text match
  for (const h of headings) {
    if (h.text.trim().toLowerCase() === raw) return h.pos;
  }

  // 3. Relaxed prefix/substring match on slug or text
  if (targetSlug.length >= 2) {
    for (const h of headings) {
      if (slugifyHeading(h.text).includes(targetSlug) || h.text.toLowerCase().includes(raw)) {
        return h.pos;
      }
    }
  }

  return null;
}
