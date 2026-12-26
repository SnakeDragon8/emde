import type { Node as PMNode } from "prosemirror-model";

const C_LIKE_LANG_RE = /^(c|h|cpp|c\+\+|cc|cxx|hpp|hh|hxx)$/;

export function isCLikeLang(lang: string): boolean {
  return C_LIKE_LANG_RE.test(lang.trim().toLowerCase());
}

/**
 * Ensures a single C/C++ peer code block cannot syntactically poison subsequent
 * concatenated peer blocks (for example, an unclosed `/*` block comment or a
 * trailing backslash line-continuation at EOF).
 */
export function sanitizePeerCBlock(code: string): string {
  let state: "normal" | "line_comment" | "block_comment" | "string" | "char" = "normal";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = i + 1 < code.length ? code[i + 1] : "";

    if (state === "line_comment") {
      if (ch === "\n") state = "normal";
      continue;
    }

    if (state === "block_comment") {
      if (ch === "*" && next === "/") {
        state = "normal";
        i++;
      }
      continue;
    }

    if (state === "string") {
      if (ch === "\\") {
        i++;
      } else if (ch === '"' || ch === "\n") {
        state = "normal";
      }
      continue;
    }

    if (state === "char") {
      if (ch === "\\") {
        i++;
      } else if (ch === "'" || ch === "\n") {
        state = "normal";
      }
      continue;
    }

    // Normal C/C++ code
    if (ch === "/" && next === "/") {
      state = "line_comment";
      i++;
    } else if (ch === "/" && next === "*") {
      state = "block_comment";
      i++;
    } else if (ch === '"') {
      state = "string";
    } else if (ch === "'") {
      state = "char";
    }
  }

  let out = code;
  if (state === "block_comment") {
    out += "\n*/";
  } else if (/(?:^|[^\\])(?:\\\\)*\\\r?$/.test(out)) {
    out += "\n";
  }
  return out;
}

const sanitizedBlockCache = new WeakMap<PMNode, string>();
const docCBlocksCache = new WeakMap<PMNode, ReadonlyArray<{ pos: number; sanitized: string }>>();

function getSanitizedBlockCode(node: PMNode): string {
  const hit = sanitizedBlockCache.get(node);
  if (hit !== undefined) return hit;
  const sanitized = sanitizePeerCBlock(node.textContent);
  sanitizedBlockCache.set(node, sanitized);
  return sanitized;
}

function getDocCLikeBlocks(doc: PMNode): ReadonlyArray<{ pos: number; sanitized: string }> {
  const hit = docCBlocksCache.get(doc);
  if (hit) return hit;
  const blocks: Array<{ pos: number; sanitized: string }> = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "code_block") {
      const lang = String(node.attrs.language || "");
      if (isCLikeLang(lang) && node.textContent.trim().length > 0) {
        blocks.push({ pos, sanitized: getSanitizedBlockCode(node) });
      }
      return false;
    }
    return !node.isTextblock;
  });
  docCBlocksCache.set(doc, blocks);
  return blocks;
}

/**
 * Collects sanitized C/C++ peer code blocks from a ProseMirror document for
 * cross-block macro/typedef/struct context, excluding non-C blocks (mermaid,
 * html, json, yaml, etc.) and optionally the active block itself.
 * Backed by WeakMaps keyed on immutable ProseMirror nodes so repeated queries
 * across 40+ blocks never re-walk the document or re-scan untouched blocks.
 */
export function collectCLikePeerCode(doc: PMNode, excludePos?: number): string | undefined {
  const blocks = getDocCLikeBlocks(doc);
  if (blocks.length === 0) return undefined;
  const parts: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].pos !== excludePos) {
      parts.push(blocks[i].sanitized);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
