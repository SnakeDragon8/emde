import type { HighlightSpan } from "@/types/emde";

export type SyntaxTokenKind =
  | "plain"
  | "comment"
  | "preproc"
  | "string"
  | "number"
  | "keyword"
  | "type"
  | "builtin-type"
  | "function"
  | "property"
  | "macro"
  | "variable"
  | "parameter"
  | "global"
  | "operator"
  | "ident";

export interface CodeScopeHints {
  params?: ReadonlySet<string>;
  globals?: ReadonlySet<string>;
  fields?: ReadonlySet<string>;
}

export interface SyntaxToken {
  text: string;
  kind: SyntaxTokenKind;
  /** True when the token is a candidate symbol for click-to-track navigation. */
  trackable?: boolean;
}

const C_LINE_TOKEN_RE =
  /(\/\/.*$|\/\*.*?\*\/|^\s*#\s*[A-Za-z_]\w*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b0[xX][0-9A-Fa-f_]+[uUlL]*\b|\b0[bB][01_]+[uUlL]*\b|\b\d+(?:\.\d+)?[uUlLfF]*\b|\b[A-Za-z_][A-Za-z0-9_]*\b|->|::|!=|==|<=|>=|<<|>>|&&|\|\||[=+\-*/%&|^~<>!?:]+|[()[\]{};,.])/g;

const C_KEYWORDS = new Set([
  "void",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "break",
  "continue",
  "return",
  "goto",
  "const",
  "static",
  "volatile",
  "extern",
  "inline",
  "register",
  "struct",
  "typedef",
  "enum",
  "union",
  "sizeof",
  "true",
  "false",
  "NULL",
  "nullptr",
  "restrict",
  "asm",
  "typeof",
  "alignas",
  "alignof",
  "static_assert",
  "thread_local",
  "noexcept",
  "decltype",
  "_Alignas",
  "_Alignof",
  "_Static_assert",
  "_Atomic",
  "_Noreturn",
  "_Thread_local",
  "__attribute__",
  "__attribute",
  "__packed",
  "__weak",
  "__inline",
  "__inline__",
  "__forceinline",
  "__asm",
  "__asm__",
  "__volatile__",
  "__const__",
  "__restrict",
  "__restrict__",
  "__typeof",
  "__typeof__",
  "__alignof",
  "__alignof__",
  "__extension__",
  "__declspec",
  "__noreturn",
  "__align",
  "class",
  "public",
  "private",
  "protected",
  "namespace",
  "template",
  "typename",
  "auto",
  "let",
  "mut",
  "fn",
  "pub",
  "impl",
  "match",
  "use",
  "mod",
  "def",
  "import",
  "from",
  "as",
  "pass",
  "None",
  "True",
  "False",
]);

const C_BUILTIN_TYPES = new Set([
  "bool",
  "_Bool",
  "char",
  "short",
  "int",
  "long",
  "float",
  "double",
  "unsigned",
  "signed",
  "size_t",
  "ssize_t",
  "ptrdiff_t",
  "uintptr_t",
  "intptr_t",
  "wchar_t",
  "char8_t",
  "char16_t",
  "char32_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "uint64_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "int64_t",
  "uint_least8_t",
  "uint_least16_t",
  "uint_least32_t",
  "uint_least64_t",
  "int_least8_t",
  "int_least16_t",
  "int_least32_t",
  "int_least64_t",
  "uint_fast8_t",
  "uint_fast16_t",
  "uint_fast32_t",
  "uint_fast64_t",
  "int_fast8_t",
  "int_fast16_t",
  "int_fast32_t",
  "int_fast64_t",
  "u8",
  "u16",
  "u32",
  "u64",
  "i8",
  "i16",
  "i32",
  "i64",
  "usize",
  "isize",
  "f32",
  "f64",
  "str",
]);

const C_PREPROC_WORDS = new Set([
  "include",
  "define",
  "undef",
  "ifdef",
  "ifndef",
  "elif",
  "endif",
  "pragma",
  "error",
  "warning",
]);

export function isBuiltinType(name: string): boolean {
  return C_BUILTIN_TYPES.has(name);
}

export function isUpperMacro(name: string): boolean {
  return (
    /^[A-Z][A-Z0-9_]{2,}$/.test(name) ||
    /^__[A-Z][A-Z0-9_]*$/.test(name) ||
    /^_[A-Z][A-Z0-9_]{2,}$/.test(name)
  );
}

export function isEmbeddedGlobal(name: string): boolean {
  return /^g_[A-Za-z0-9_]+$/.test(name);
}

export function isTrackableSyntaxToken(text: string, kind: SyntaxTokenKind): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text) || C_KEYWORDS.has(text)) {
    return false;
  }
  if (kind === "builtin-type") {
    return text.endsWith("_t");
  }
  return (
    kind === "type" ||
    kind === "function" ||
    kind === "property" ||
    kind === "variable" ||
    kind === "ident" ||
    kind === "parameter" ||
    kind === "global" ||
    kind === "preproc" ||
    kind === "macro"
  );
}

/**
 * Lightweight scope scanner for C/C++ files & snippets to distinguish parameters and file-scope
 * globals across Context Window, Print, Diff Drawer, and Hover Peek cards (matches Rust Tree-sitter).
 */
export function collectCodeScopes(source: string): {
  params: Set<string>;
  globals: Set<string>;
  fields: Set<string>;
} {
  const params = new Set<string>();
  const globals = new Set<string>();
  const fields = new Set<string>();
  if (!source) return { params, globals, fields };

  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");

  // 1. Function parameter names from headers (`ret fn(Type *a, const Bar_t b) {` or `;`)
  const fnRe = /\b[A-Za-z_]\w*\s*\(([^()]{1,360})\)\s*(?:\{|;)/g;
  let fm: RegExpExecArray | null;
  while ((fm = fnRe.exec(cleaned)) !== null) {
    const inner = fm[1].trim();
    if (!inner || inner === "void") continue;
    for (const part of inner.split(",")) {
      const p = part.trim().replace(/\[[^\]]*\]\s*$/, "").trim();
      const idM = p.match(/([A-Za-z_]\w*)$/);
      if (idM) {
        const name = idM[1];
        if (!C_KEYWORDS.has(name) && !C_BUILTIN_TYPES.has(name) && !name.endsWith("_t")) {
          params.add(name);
        }
      }
    }
  }

  // Detect function-body region fragments (top-level executable statements outside any function)
  // so local declarations inside `region` excerpts are never misclassified as file-scope globals.
  const rawLines = cleaned.split("\n");
  let isFunctionFragment = false;
  {
    let probeDepth = 0;
    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (probeDepth === 0 && line && !line.startsWith("#")) {
        if (
          /^(?:if|for|while|switch|return|break|continue|goto)\b/.test(line) ||
          /^(?:\(\s*void\s*\)|[A-Za-z_]\w*(?:\s*->|\s*\.|\s*\[[^\]]*\]|\s*\()[^;]*;)/.test(line) ||
          /^[A-Za-z_]\w*\s*(?:[+\-*/%&|^]|<<|>>)?=\s*/.test(line)
        ) {
          isFunctionFragment = true;
          break;
        }
      }
      for (let i = 0; i < rawLine.length; i++) {
        if (rawLine[i] === "{") probeDepth++;
        else if (rawLine[i] === "}") probeDepth = Math.max(0, probeDepth - 1);
      }
    }
  }

  // 2. File-scope global variable declarations (brace depth 0) & struct/union field declarations
  let depth = 0;
  const braceStack: Array<"struct" | "other"> = [];
  let pendingStruct = false;
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    const inStructBody =
      braceStack.length > 0 && braceStack[braceStack.length - 1] === "struct";
    if (line && /\b(?:struct|union)\b/.test(line) && !line.includes(";")) {
      pendingStruct = true;
    }
    if (
      inStructBody &&
      line &&
      !line.startsWith("#") &&
      !line.startsWith("typedef") &&
      !line.includes("=") &&
      !line.includes("(")
    ) {
      const fld = line.match(
        /^(?:(?:volatile|const|__IO|__I|__O|unsigned|signed|long|short)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_]\w*\s*[*&\s]+([A-Za-z_]\w*)\s*(?:\[[^\]]*\]|:\s*\d+)?\s*;/
      );
      if (fld && !C_KEYWORDS.has(fld[1]) && !C_BUILTIN_TYPES.has(fld[1])) {
        fields.add(fld[1]);
      }
    } else if (
      !isFunctionFragment &&
      depth === 0 &&
      line &&
      !line.startsWith("#") &&
      !line.startsWith("typedef") &&
      !line.includes("(")
    ) {
      const m = line.match(
        /^(?:(?:static|extern|volatile|const|__IO|__I|__O|register)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_]\w*\s*[*&\s]+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(?:=|;)/
      );
      if (m && !C_KEYWORDS.has(m[1]) && !C_BUILTIN_TYPES.has(m[1])) {
        globals.add(m[1]);
      }
    }
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === "{") {
        depth++;
        braceStack.push(pendingStruct ? "struct" : "other");
        pendingStruct = false;
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
        braceStack.pop();
      } else if (ch === ";" && pendingStruct) {
        pendingStruct = false;
      }
    }
  }

  return { params, globals, fields };
}

/**
 * Lightweight deterministic single-line syntax tokenizer shared across:
 * - Inline Drift Diff Drawer (CodeBlockNodeView)
 * - External Change / History Hunk Modal (HunkReviewModal)
 * - Right Inspector Context Window (RightInspector)
 * - Macro Expansion Popover Strip (engineeringDashboard)
 * - Colorful Print & References Panel
 */
export function tokenizeCodeLine(
  text: string,
  lang = "c",
  scope?: CodeScopeHints
): SyntaxToken[] {
  const normLang = lang.trim().toLowerCase();
  if (normLang === "text" || normLang === "txt" || normLang === "plain") {
    return [{ text, kind: "plain" }];
  }
  const isMarkdown = normLang === "md" || normLang === "markdown";

  if (isMarkdown) {
    if (/^\s*#{1,6}\s/.test(text)) {
      return [{ text, kind: "keyword" }];
    }
    if (/^\s*<!--.*-->$/.test(text)) {
      return [{ text, kind: "comment" }];
    }
    if (/^\s*```/.test(text)) {
      return [{ text, kind: "preproc" }];
    }
  }

  // Special fast-path for `#include <header.h>` so angle-bracket header paths get string highlighting
  if (!isMarkdown) {
    const incMatch = text.match(/^(\s*#\s*include)(\s+)(<[^>]+>)([\s\S]*)$/);
    if (incMatch) {
      const head: SyntaxToken[] = [
        { text: incMatch[1], kind: "preproc" },
        { text: incMatch[2], kind: "plain" },
        { text: incMatch[3], kind: "string" },
      ];
      if (incMatch[4]) head.push(...tokenizeCodeLine(incMatch[4], lang));
      return head;
    }
  }

  const out: SyntaxToken[] = [];
  let lastIndex = 0;
  let prevMeaningful: { text: string; kind: SyntaxTokenKind } | null = null;
  let afterTypeSpec = false;
  C_LINE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = C_LINE_TOKEN_RE.exec(text)) !== null) {
    if (m.index > lastIndex) {
      const gap = text.slice(lastIndex, m.index);
      out.push({ text: gap, kind: "plain" });
      const trimmedGap = gap.trim();
      if (trimmedGap) {
        prevMeaningful = { text: trimmedGap, kind: "plain" };
        afterTypeSpec = false;
      }
    }
    const tok = m[0];
    lastIndex = m.index + tok.length;

    let pushed: SyntaxToken;
    if (tok.startsWith("//") || tok.startsWith("/*")) {
      pushed = { text: tok, kind: "comment" };
    } else if (tok.trimStart().startsWith("#")) {
      pushed = { text: tok, kind: isMarkdown ? "keyword" : "preproc" };
    } else if (tok.startsWith('"') || tok.startsWith("'")) {
      pushed = { text: tok, kind: "string" };
    } else if (/^\d/.test(tok)) {
      pushed = { text: tok, kind: "number" };
    } else if (!/^[A-Za-z_]/.test(tok)) {
      pushed = {
        text: tok,
        kind: isMarkdown && /^[()[\]{};,.]$/.test(tok) ? "plain" : "operator",
      };
    } else if (C_KEYWORDS.has(tok)) {
      pushed = { text: tok, kind: "keyword" };
    } else if (C_BUILTIN_TYPES.has(tok)) {
      // Standard <stdint.h>/<stddef.h> typedefs (*_t) keep builtin-type color AND remain navigable to stdint.h,
      // while true primitive language keywords (int, char, void, unsigned...) stay non-navigable.
      pushed = {
        text: tok,
        kind: "builtin-type",
        ...(tok.endsWith("_t") ? { trackable: true } : {}),
      };
    } else if (!C_PREPROC_WORDS.has(tok) && (!isMarkdown || tok.length >= 2)) {
      const restTrimmed = text.slice(lastIndex).trimStart();
      const nextChar = restTrimmed[0];
      const isMemberAccess =
        prevMeaningful?.text === "->" ||
        (!isMarkdown && prevMeaningful?.text.endsWith("."));
      const hasStructFieldSyntax =
        !isMarkdown &&
        afterTypeSpec &&
        (nextChar === ":" ||
          ((nextChar === ";" || nextChar === "[") && !restTrimmed.includes("=")));
      const isStructFieldDecl = scope?.fields
        ? hasStructFieldSyntax && scope.fields.has(tok)
        : hasStructFieldSyntax;
      const isPreprocTarget = prevMeaningful?.kind === "preproc";
      const isTagTypeName =
        prevMeaningful?.text === "struct" ||
        prevMeaningful?.text === "union" ||
        prevMeaningful?.text === "enum" ||
        prevMeaningful?.text === "class";
      const isUpperMacroHit = isUpperMacro(tok);
      const isEmbeddedGlobalHit = isEmbeddedGlobal(tok);

      if (isPreprocTarget) {
        pushed = { text: tok, kind: "macro", trackable: true };
      } else if (tok.endsWith("_t") || tok.endsWith("_TypeDef") || isTagTypeName) {
        pushed = { text: tok, kind: "type", trackable: true };
      } else if (isMemberAccess || isStructFieldDecl) {
        pushed = { text: tok, kind: "property", trackable: true };
      } else if (isUpperMacroHit) {
        pushed = { text: tok, kind: "macro", trackable: true };
      } else if (nextChar === "(") {
        pushed = { text: tok, kind: "function", trackable: true };
      } else if (isMarkdown) {
        pushed = { text: tok, kind: "plain", trackable: true };
      } else if (scope?.params?.has(tok)) {
        pushed = { text: tok, kind: "parameter", trackable: true };
      } else if (scope?.globals?.has(tok) || isEmbeddedGlobalHit) {
        pushed = { text: tok, kind: "global", trackable: true };
      } else {
        pushed = { text: tok, kind: "variable", trackable: true };
      }
    } else {
      pushed = { text: tok, kind: "plain" };
    }

    out.push(pushed);
    if (pushed.kind !== "comment") {
      prevMeaningful = { text: tok.trim(), kind: pushed.kind };
      if (pushed.kind === "type" || pushed.kind === "builtin-type" || tok === "void") {
        afterTypeSpec = true;
      } else if (
        afterTypeSpec &&
        (tok === "*" || tok === "**" || tok === "const" || tok === "volatile")
      ) {
        afterTypeSpec = true;
      } else {
        afterTypeSpec = false;
      }
    }
  }

  if (lastIndex < text.length) {
    out.push({ text: text.slice(lastIndex), kind: "plain" });
  }
  return out;
}

export function syntaxKindToClass(kind: SyntaxTokenKind): string | null {
  switch (kind) {
    case "comment":
      return "emde-ts-comment";
    case "preproc":
    case "macro":
      return "emde-ts-preproc";
    case "string":
      return "emde-ts-string";
    case "number":
      return "emde-ts-number";
    case "keyword":
      return "emde-ts-keyword";
    case "type":
      return "emde-ts-type";
    case "builtin-type":
      return "emde-ts-builtin-type";
    case "function":
      return "emde-ts-function";
    case "property":
      return "emde-ts-property";
    case "variable":
    case "ident":
      return "emde-ts-variable";
    case "parameter":
      return "emde-ts-parameter";
    case "global":
      return "emde-ts-global";
    case "operator":
      return "emde-ts-operator";
    default:
      return null;
  }
}

/**
 * Converts authoritative Rust Tree-sitter `HighlightSpan[]` over `fullCode` (`lines.join("\n")`)
 * into per-line `SyntaxToken[][]` with exact column preservation and unified `trackable` metadata.
 * Unspanned non-whitespace gaps (such as Tree-sitter's opaque `#define` `preproc_arg` bodies)
 * are refined via `tokenizeCodeLine` so macro bodies remain colored & clickable.
 */
export function highlightSpansToLineTokens(
  fullCode: string,
  lines: string[],
  spans: HighlightSpan[],
  lang = "c",
  scope?: CodeScopeHints
): SyntaxToken[][] {
  const out: SyntaxToken[][] = Array.from({ length: lines.length }, () => []);
  if (lines.length === 0) return out;

  let byteToUtf16: Uint32Array | null = null;
  if (/[^\x00-\x7f]/.test(fullCode)) {
    const table = new Uint32Array(new TextEncoder().encode(fullCode).length + 1);
    let byte = 0;
    for (let i = 0; i < fullCode.length; ) {
      const cp = fullCode.codePointAt(i)!;
      const bytes = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
      table.fill(i, byte, byte + bytes);
      byte += bytes;
      i += cp > 65535 ? 2 : 1;
    }
    table[byte] = fullCode.length;
    byteToUtf16 = table;
  }

  const offset = (byte: number) =>
    byteToUtf16
      ? byteToUtf16[Math.min(byte, byteToUtf16.length - 1)]
      : Math.min(byte, fullCode.length);

  let lineIdx = 0;
  const pushSegment = (segmentText: string, kind: SyntaxTokenKind | null) => {
    const parts = segmentText.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lineIdx++;
      const part = parts[i];
      if (!part || lineIdx >= out.length) continue;
      if (kind === null) {
        if (!part.trim()) {
          out[lineIdx].push({ text: part, kind: "plain" });
        } else {
          // Refine unspanned non-whitespace fragments (e.g. `#define` bodies) with unified tokenizer
          out[lineIdx].push(...tokenizeCodeLine(part, lang, scope));
        }
      } else {
        out[lineIdx].push({
          text: part,
          kind,
          ...(isTrackableSyntaxToken(part, kind) ? { trackable: true } : {}),
        });
      }
    }
  };

  let cursor = 0;
  for (const s of spans) {
    const from = offset(s.startByte);
    const to = offset(s.endByte);
    if (to <= from || from < cursor || to > fullCode.length) continue;
    if (from > cursor) {
      pushSegment(fullCode.slice(cursor, from), null);
    }
    const kind = (s.kind as SyntaxTokenKind) || "plain";
    pushSegment(fullCode.slice(from, to), kind);
    cursor = to;
  }
  if (cursor < fullCode.length) {
    pushSegment(fullCode.slice(cursor), null);
  }
  return out;
}

/** Appends syntax-highlighted spans directly into a DOM `<code>` host (zero HTML injection risk). */
export function renderHighlightedCodeInto(
  host: HTMLElement,
  text: string,
  lang = "c",
  scope?: CodeScopeHints
): void {
  host.textContent = "";
  const tokens = tokenizeCodeLine(text, lang, scope);
  for (const tok of tokens) {
    const cls = syntaxKindToClass(tok.kind);
    if (!cls) {
      host.appendChild(document.createTextNode(tok.text));
    } else {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = tok.text;
      host.appendChild(span);
    }
  }
}
