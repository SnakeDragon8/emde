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

/**
 * Collects sanitized C/C++ peer code blocks from a ProseMirror document for
 * cross-block macro/typedef/struct context, excluding non-C blocks (mermaid,
 * html, json, yaml, etc.) and optionally the active block itself.
 */
export function collectCLikePeerCode(doc: PMNode, excludePos?: number): string | undefined {
  const parts: string[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "code_block") {
      if (pos !== excludePos) {
        const lang = String(node.attrs.language || "");
        if (isCLikeLang(lang) && node.textContent.trim().length > 0) {
          parts.push(sanitizePeerCBlock(node.textContent));
        }
      }
      return false;
    }
    return !node.isTextblock;
  });
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}
