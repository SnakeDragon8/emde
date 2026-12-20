import { markdownPath } from "./fileLanguage";
import type { ContextMenuAction, TreeNode } from "@/types/emde";
import { highlightCLikeWithInlineAsm } from "@/utils/syntaxHighlight";
import {
  isAsmLang,
  isAsmLocalLabel,
  isAsmPath,
  isLinkerLang,
  isLinkerPath,
  isNonNavAsmWord,
  isNonNavLinkerWord,
} from "@/utils/asmLdShared";

export { markdownPath };

export interface ReferenceQuery {
  symbol: string;
  origin?: { path: string; line: number; col: number };
}

export interface ReferenceHit {
  relPath: string;
  line: number;
  col: number;
  text: string;
  display?: string;
  definition: boolean;
  semantic: boolean;
  symbolKind?: string;
}

export interface ReferenceResults {
  symbol: string;
  hits: ReferenceHit[];
  status?: string;
}

export type FindReferences = (query: ReferenceQuery) => void;

export function referenceShortcut(e: KeyboardEvent) {
  return e.key === "F12" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing;
}

export function referenceAction(query: ReferenceQuery, find: FindReferences): ContextMenuAction {
  return { id: "find-references", label: "查找引用", shortcut: "Shift+F12", run: () => find(query) };
}

const keywords = new Set(("alignas alignof and asm auto bool break case catch char char8_t char16_t char32_t class const constexpr consteval constinit const_cast continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator or private protected public register reinterpret_cast return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while restrict typeof _Bool _Alignas _Alignof _Atomic _Noreturn _Static_assert _Thread_local __attribute__ __attribute __packed __weak __inline __inline__ __forceinline __asm __asm__ __volatile__ __const__ __restrict __restrict__ __typeof __typeof__ __alignof __alignof__ __extension__ __declspec __noreturn __align").split(" "));
export const cLanguage = /^(?:c|h|cc|cpp|c\+\+|cxx|hpp|hh|hxx|inc|inl)$/i;
export const navigableCodeLanguage =
  /^(?:c|h|cc|cpp|c\+\+|cxx|hpp|hh|hxx|inc|inl|asm|s|a51|armasm|gas|ld|lds|linker|icf|sct)$/i;


// Mask literals, comments and directive names without shifting UTF-16 offsets.
function mask(code: string, lang = "c") {
  if (isAsmLang(lang)) {
    return code.replace(
      /\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|;[^\n]*|@[^\n]*|^\s*#\s*(?:include\b[^\n]*|(?:define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b)|(?:^|(?<=\S))[ \t]*#(?:\s|#|$)[^\n]*|^\s*#[^\n]*|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
      part => part.replace(/[^\r\n]/g, " ")
    );
  }
  if (isLinkerLang(lang)) {
    return code.replace(
      /\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|;[^\n]*|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
      part => part.replace(/[^\r\n]/g, " ")
    );
  }
  return code.replace(/\b(?:u8|[LuU])?R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|(?![\s\S]))|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|^\s*#\s*(?:include\b[^\n]*|\w+)|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
    part => part.replace(/[^\r\n]/g, " "));
}

export function identifierAt(code: string, pos: number, lang = "c") {
  if (pos < 0 || pos > code.length) return null;
  const clean = mask(code, lang);
  let start = pos, end = pos;
  while (start && /\w/.test(clean[start - 1])) start--;
  while (end < clean.length && /\w/.test(clean[end])) end++;
  if (isAsmLang(lang)) {
    // Support GAS file-local `.L*` labels (`.Lenter_main`, `.Lbss_loop`)
    if (start > 0 && clean[start - 1] === "." && clean[start] === "L") {
      start--;
    } else if (start === end && clean[start] === "." && clean[start + 1] === "L") {
      end = start + 1;
      while (end < clean.length && /[A-Za-z0-9_.$]/.test(clean[end])) end++;
    }
    const symbol = clean.slice(start, end);
    if (isAsmLocalLabel(symbol)) {
      const prev = start > 0 ? clean[start - 1] : "";
      if (prev === "." || prev === "%" || /\w/.test(prev)) return null;
      return { symbol, start };
    }
    if (!/^[A-Za-z_]\w*$/.test(symbol)) return null;
    const prev = start > 0 ? clean[start - 1] : "";
    if (prev === "." || prev === "%" || isNonNavAsmWord(symbol)) return null;
    return { symbol, start };
  }
  const symbol = clean.slice(start, end);
  if (!/^[A-Za-z_]\w*$/.test(symbol)) return null;
  if (isLinkerLang(lang)) {
    const prev = start > 0 ? clean[start - 1] : "";
    if (prev === "." || prev === "+" || isNonNavLinkerWord(symbol)) return null;
    return { symbol, start };
  }
  if (keywords.has(symbol)) return null;
  // Skip GCC inline-asm symbolic operand alias `: [pm] "=&r"(var)` (not a C identifier)
  if (
    start > 0 &&
    code[start - 1] === "[" &&
    /^\]\s*"/.test(code.slice(end))
  ) {
    return null;
  }
  return { symbol, start };
}

const C_DECL_TYPE_KEYWORDS = new Set([
  "void",
  "bool",
  "char",
  "short",
  "int",
  "long",
  "float",
  "double",
  "signed",
  "unsigned",
  "const",
  "volatile",
  "static",
  "extern",
  "inline",
  "register",
  "auto",
  "struct",
  "union",
  "enum",
  "class",
  "typename",
  "typedef",
  "constexpr",
  "size_t",
  "ssize_t",
  "ptrdiff_t",
  "intptr_t",
  "uintptr_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "uint64_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "int64_t",
]);

const C_NON_DECL_LEADERS = new Set([
  "return",
  "case",
  "throw",
  "if",
  "while",
  "for",
  "else",
  "switch",
  "sizeof",
  "typeof",
  "alignof",
  "goto",
  "delete",
  "new",
]);

function isLikelyTypeToken(tok: string): boolean {
  return (
    C_DECL_TYPE_KEYWORDS.has(tok) ||
    tok.endsWith("_t") ||
    tok.endsWith("_TypeDef") ||
    /^[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*$/.test(tok)
  );
}

function isDefinitionContext(
  rawLine: string,
  maskedLine: string,
  index: number,
  symbol: string
): boolean {
  const rawBefore = rawLine.slice(0, index);
  const before = maskedLine.slice(0, index);
  const after = maskedLine.slice(index + symbol.length);

  // 1. Preprocessor macro definition: `#define SYMBOL`
  if (/^\s*#\s*define\s+$/.test(rawBefore)) return true;

  // 2. Enumerator / standalone ALL_CAPS constant definition: `ENUM_VAL = ...`
  if (/^[A-Z_][A-Z0-9_]*$/.test(symbol) && !before.trim() && /^\s*=(?!=)/.test(after)) {
    return true;
  }

  // 3. Tag definition: `struct Foo {`, `enum Bar : uint8_t {`
  if (/\b(?:struct|union|enum|class)\s+$/.test(before) && /^\s*[{:]/.test(after)) {
    return true;
  }

  // 4. Typedef alias at statement end: `typedef ... Foo_t;` or `} Foo_t;`
  if (/^\s*typedef\b/.test(before) && /^\s*(?:\[[^\]]*\])?\s*;/.test(after)) {
    return true;
  }

  // 5. Variable / field / parameter / function declaration
  //    Must be followed by a valid declarator continuation (never an infix expression).
  if (!/^\s*(?:;|=(?!=)|\[|\(|,|\)|:|\{|$)/.test(after)) {
    return false;
  }

  // Extract the local clause after the last `;`, `{`, `}`, `,`, or `(`.
  const boundaryIdx = Math.max(
    before.lastIndexOf(";"),
    before.lastIndexOf("{"),
    before.lastIndexOf("}"),
    before.lastIndexOf(","),
    before.lastIndexOf("(")
  );
  const boundaryChar = boundaryIdx >= 0 ? before[boundaryIdx] : "";
  const prefixBeforeBoundary = boundaryIdx >= 0 ? before.slice(0, boundaryIdx) : "";
  const clause = before.slice(boundaryIdx + 1);

  // Anything inside an assignment RHS (`x = (a & B)`), control condition (`if (a & B)`),
  // or type cast (`(uint16_t)(a & B)`) is an expression, NEVER a declaration.
  if (boundaryChar === "(") {
    if (/=\s*(?:\([^)]*\)\s*)*$/.test(prefixBeforeBoundary)) return false;
    if (/\)\s*$/.test(prefixBeforeBoundary)) return false;
    if (/\b(?:if|while|for|switch|return|sizeof|typeof)\s*$/.test(prefixBeforeBoundary)) {
      return false;
    }
    // Parameter list `(` must immediately follow a declarator/function identifier.
    if (!/[A-Za-z_]\w*\s*$/.test(prefixBeforeBoundary)) return false;
  }

  // Reject binary expressions (`a & B`, `a * B`) where `&` or `*` has whitespace on both sides
  // unless preceded by a clear type keyword, and NEVER treat `raw_word & ` as a C++ reference.
  if (/\s&\s+$/.test(clause)) return false;

  const declMatch = clause.match(/^\s*([A-Za-z_]\w*(?:\s+[A-Za-z_]\w*)*)(\s*[*&]*\s*)$/);
  if (!declMatch) return false;

  const words = declMatch[1].trim().split(/\s+/);
  const ptrTail = declMatch[2];
  if (words.length === 0 || C_NON_DECL_LEADERS.has(words[0])) return false;

  // Must separate type specifier from symbol via whitespace or pointer/ref sigil.
  if (!ptrTail.length) return false;

  // If `*` has whitespace on BOTH sides (`mech_angle * cfg`), only accept if type is explicit.
  if (/\s\*\s+$/.test(clause) && !words.some((w) => C_DECL_TYPE_KEYWORDS.has(w))) {
    return false;
  }

  // If there is only a single word before the symbol (e.g. `Port p` vs `raw_word & MASK`),
  // require that word to look like a type specifier rather than a local variable name.
  if (words.length === 1 && !isLikelyTypeToken(words[0])) {
    return false;
  }

  return true;
}

function resolveTypedefDisplay(lines: string[], lineIdx: number, symbol: string): string | undefined {
  const raw = lines[lineIdx] || "";
  if (!/^\s*\}\s*[A-Za-z_]\w*\s*;/.test(raw)) return undefined;
  const start = Math.max(0, lineIdx - 80);
  for (let i = lineIdx; i >= start; i--) {
    const m = lines[i].match(/\btypedef\s+(struct|union|enum)\b/);
    if (m) return `typedef ${m[1]} ${symbol}`;
  }
  return undefined;
}

function isAsmDefContext(maskedLine: string, index: number, symbol: string): boolean {
  const before = maskedLine.slice(0, index).trim();
  const after = maskedLine.slice(index + symbol.length).trimStart();
  if (!before && after.startsWith(":")) return true;
  if (!before && /^(?:PROC|EQU|SETA|SETL|SETS|MACRO|RN|=)\b/i.test(after)) return true;
  if (/^(?:\.equ|\.set|\.equiv|\.macro|#\s*define)$/i.test(before)) return true;
  return false;
}

function isLinkerDefContext(maskedLine: string, index: number, symbol: string): boolean {
  const before = maskedLine.slice(0, index).trim();
  const after = maskedLine.slice(index + symbol.length).trimStart();
  if (!before && /^=(?!=)/.test(after)) return true;
  if (/\bPROVIDE(?:_HIDDEN)?\s*\($/i.test(before) && /^=(?!=)/.test(after)) return true;
  if (/^define\s+(?:exported\s+)?(?:symbol|region|block)$/i.test(before)) return true;
  if (!before && after.includes(":") && /\b(?:ORIGIN|ORG|LENGTH|LEN)\b/i.test(after)) return true;
  if (!before && after.endsWith("{") && !after.includes("=") && /^(?:0x|\+)/i.test(after)) return true;
  return false;
}

export function scanReferences(relPath: string, source: string, symbol: string): ReferenceHit[] {
  const isLocalDotAsm = isAsmLocalLabel(symbol);
  if (!isLocalDotAsm && (!identifierAt(symbol, 0) || !/^[A-Za-z_]\w*$/.test(symbol))) return [];
  const lines = source.split(/\r?\n/);
  const hits: ReferenceHit[] = [];
  function scan(code: string, firstLine: number, offset = 0, inline = false, lang = "c") {
    const asmMode = isAsmLang(lang);
    const ldMode = isLinkerLang(lang);
    if (isLocalDotAsm && !asmMode) return;
    const tokenRe = isLocalDotAsm ? /\.L[A-Za-z0-9_.$]+/g : /\b[A-Za-z_]\w*\b/g;
    mask(code, lang).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(tokenRe)) {
        if (m[0] !== symbol) continue;
        const idx = m.index!;
        if (isLocalDotAsm) {
          const prev = idx > 0 ? line[idx - 1] : "";
          const next = idx + symbol.length < line.length ? line[idx + symbol.length] : "";
          if ((prev && /[\w.%]/.test(prev)) || (next && /[\w.$]/.test(next))) continue;
        } else if ((asmMode || ldMode) && idx > 0 && (line[idx - 1] === "." || (asmMode && line[idx - 1] === "%"))) {
          continue;
        } else if (
          !asmMode &&
          !ldMode &&
          idx > 0 &&
          lines[firstLine + i]?.[idx - 1] === "[" &&
          /^\]\s*"/.test((lines[firstLine + i] ?? "").slice(idx + symbol.length))
        ) {
          continue;
        }
        const typedefDisplay = !inline && !asmMode && !ldMode
          ? resolveTypedefDisplay(lines, firstLine + i, symbol)
          : undefined;
        const definition =
          !inline &&
          (asmMode
            ? isAsmDefContext(line, idx, symbol)
            : ldMode
            ? isLinkerDefContext(line, idx, symbol)
            : Boolean(typedefDisplay) ||
              isDefinitionContext(lines[firstLine + i], line, idx, symbol));
        hits.push({
          relPath,
          line: firstLine + i + 1,
          col: offset + idx + 1,
          text: lines[firstLine + i],
          ...(typedefDisplay ? { display: typedefDisplay } : {}),
          definition,
          semantic: false,
        });
      }
    });
    // Parity with Rust `references.rs`: include symbol references inside C/C++ inline-asm templates
    if (!inline && !asmMode && !ldMode && (code.includes("asm") || code.includes("ASM")) && code.includes(symbol)) {
      const seen = new Set(hits.map((h) => `${h.line}:${h.col}`));
      const spans = highlightCLikeWithInlineAsm(lang, code);
      const byteToChar = (() => {
        if (!/[^\x00-\x7f]/.test(code)) return null;
        const table = new Uint32Array(new TextEncoder().encode(code).length + 1);
        let b = 0;
        for (let ci = 0; ci < code.length; ) {
          const cp = code.codePointAt(ci)!;
          const nb = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
          table.fill(ci, b, b + nb);
          b += nb;
          ci += cp > 65535 ? 2 : 1;
        }
        table[b] = code.length;
        return table;
      })();
      const lineStarts: number[] = [0];
      for (let ci = 0; ci < code.length; ci++) {
        if (code[ci] === "\n") lineStarts.push(ci + 1);
      }
      for (const s of spans) {
        if (s.role !== "symbol") continue;
        const from = byteToChar ? byteToChar[Math.min(s.startByte, byteToChar.length - 1)] : s.startByte;
        const to = byteToChar ? byteToChar[Math.min(s.endByte, byteToChar.length - 1)] : s.endByte;
        if (code.slice(from, to) !== symbol) continue;
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (lineStarts[mid] <= from) lo = mid + 1;
          else hi = mid - 1;
        }
        const row = Math.max(0, hi);
        const col = offset + (from - lineStarts[row]) + 1;
        const lineNo = firstLine + row + 1;
        const key = `${lineNo}:${col}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          relPath,
          line: lineNo,
          col,
          text: lines[firstLine + row] ?? "",
          definition: false,
          semantic: false,
        });
      }
    }
  }
  if (!markdownPath.test(relPath)) {
    const fileLang = isAsmPath(relPath) ? "asm" : isLinkerPath(relPath) ? "ld" : "c";
    scan(lines.join("\n"), 0, 0, false, fileLang);
    return hits;
  }
  let fence: { marker: string; first: number; enabled: boolean; lang: string } | undefined;
  lines.forEach((line, i) => {
    const start = line.match(/^\s*(\x60{3,}|~{3,})\s*([^\s]*)/);
    if (fence) {
      if (start && start[1].startsWith(fence.marker) && !start[2]) {
        if (fence.enabled) scan(lines.slice(fence.first, i).join("\n"), fence.first, 0, false, fence.lang);
        fence = undefined;
      }
    } else if (start) {
      const fenceLang = start[2] || "";
      fence = {
        marker: start[1],
        first: i + 1,
        enabled: navigableCodeLanguage.test(fenceLang),
        lang: fenceLang || "c",
      };
    } else {
      for (const m of line.matchAll(/(\x60+)([^\x60]+)\1/g)) scan(m[2], i, m.index! + m[1].length, true, "c");
    }
  });
  if (fence?.enabled) scan(lines.slice(fence.first).join("\n"), fence.first, 0, false, fence.lang);
  return hits;
}

export async function documentReferences(
  symbol: string,
  tree: TreeNode[],
  open: Map<string, string>,
  read: (path: string) => Promise<string>
) {
  const paths = new Set([...open.keys()].filter((path) => markdownPath.test(path)));
  function visit(nodes: TreeNode[]) {
    for (const node of nodes) {
      if (node.isDir) visit(node.children);
      else if (markdownPath.test(node.relPath)) paths.add(node.relPath);
    }
  }
  visit(tree);

  const pathList = [...paths];
  const texts = new Map<string, string>();
  const toRead: string[] = [];
  for (const path of pathList) {
    const cached = open.get(path);
    if (cached !== undefined) texts.set(path, cached);
    else toRead.push(path);
  }

  // Read closed Markdown files in bounded parallel batches instead of sequentially awaiting each IPC.
  const BATCH_SIZE = 8;
  for (let i = 0; i < toRead.length; i += BATCH_SIZE) {
    const chunk = toRead.slice(i, i + BATCH_SIZE);
    const loaded = await Promise.all(
      chunk.map(async (path) => [path, await read(path).catch(() => "")] as const)
    );
    for (const [path, text] of loaded) {
      texts.set(path, text);
    }
  }

  const hits: ReferenceHit[] = [];
  for (const path of pathList) {
    const text = texts.get(path) ?? "";
    if (text.includes(symbol)) hits.push(...scanReferences(path, text, symbol));
  }
  return hits;
}
