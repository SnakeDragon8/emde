export interface SourceAnchorMeta {
  src: string;
  symbol?: string;
  region?: string;
  lines?: string;
  hash?: string;
  locatorLabel: string;
}

const ANCHOR_SRC_RE = /emde:src="([^"]+)"/;
const ANCHOR_SYMBOL_RE = /symbol="([^"]+)"/;
const ANCHOR_REGION_RE = /region="([^"]+)"/;
const ANCHOR_LINES_RE = /lines="([^"]+)"/;
const ANCHOR_HASH_RE = /hash="([^"]+)"/;

export function isSourceAnchorComment(raw: string): boolean {
  return ANCHOR_SRC_RE.test(raw);
}

/**
 * Single source of truth for parsing `<!-- emde:src="..." symbol|region|lines="..." hash="..." -->`
 * source-anchor HTML comments across the editor, node views, and inspector.
 */
export function parseSourceAnchorMeta(raw: string): SourceAnchorMeta | null {
  const src = raw.match(ANCHOR_SRC_RE)?.[1];
  if (!src) return null;
  const symbol = raw.match(ANCHOR_SYMBOL_RE)?.[1];
  const region = raw.match(ANCHOR_REGION_RE)?.[1];
  const lines = raw.match(ANCHOR_LINES_RE)?.[1];
  const hash = raw.match(ANCHOR_HASH_RE)?.[1];
  const locatorLabel = symbol ? symbol : region ? `#${region}` : lines ? `L${lines}` : "";
  return { src, symbol, region, lines, hash, locatorLabel };
}
