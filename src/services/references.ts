import { markdownPath } from "./fileLanguage";
import type { ContextMenuAction, TreeNode } from "@/types/emde";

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


// Mask literals, comments and directive names without shifting UTF-16 offsets.
function mask(code: string) {
  return code.replace(/\b(?:u8|[LuU])?R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|(?![\s\S]))|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|^\s*#\s*(?:include\b[^\n]*|\w+)|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
    part => part.replace(/[^\r\n]/g, " "));
}

export function identifierAt(code: string, pos: number) {
  if (pos < 0 || pos > code.length) return null;
  const clean = mask(code);
  let start = pos, end = pos;
  while (start && /\w/.test(clean[start - 1])) start--;
  while (end < clean.length && /\w/.test(clean[end])) end++;
  const symbol = clean.slice(start, end);
  if (!/^[A-Za-z_]\w*$/.test(symbol) || keywords.has(symbol)) return null;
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

export function scanReferences(relPath: string, source: string, symbol: string): ReferenceHit[] {
  if (!identifierAt(symbol, 0) || !/^[A-Za-z_]\w*$/.test(symbol)) return [];
  const lines = source.split(/\r?\n/);
  const hits: ReferenceHit[] = [];
  function scan(code: string, firstLine: number, offset = 0, inline = false) {
    mask(code).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(/\b[A-Za-z_]\w*\b/g)) {
        if (m[0] !== symbol) continue;
        const typedefDisplay = !inline
          ? resolveTypedefDisplay(lines, firstLine + i, symbol)
          : undefined;
        const definition =
          !inline &&
          (Boolean(typedefDisplay) ||
            isDefinitionContext(lines[firstLine + i], line, m.index!, symbol));
        hits.push({
          relPath,
          line: firstLine + i + 1,
          col: offset + m.index! + 1,
          text: lines[firstLine + i],
          ...(typedefDisplay ? { display: typedefDisplay } : {}),
          definition,
          semantic: false,
        });
      }
    });
  }
  if (!markdownPath.test(relPath)) {
    scan(lines.join("\n"), 0);
    return hits;
  }
  let fence: { marker: string; first: number; enabled: boolean } | undefined;
  lines.forEach((line, i) => {
    const start = line.match(/^\s*(\x60{3,}|~{3,})\s*([^\s]*)/);
    if (fence) {
      if (start && start[1].startsWith(fence.marker) && !start[2]) {
        if (fence.enabled) scan(lines.slice(fence.first, i).join("\n"), fence.first);
        fence = undefined;
      }
    } else if (start) {
      fence = { marker: start[1], first: i+1, enabled: cLanguage.test(start[2]) };
    } else {
      for (const m of line.matchAll(/(\x60+)([^\x60]+)\1/g)) scan(m[2], i, m.index! + m[1].length, true);
    }
  });
  if (fence?.enabled) scan(lines.slice(fence.first).join("\n"), fence.first);
  return hits;
}

export async function documentReferences(symbol: string, tree: TreeNode[], open: Map<string,string>,
  read: (path: string) => Promise<string>) {
  const paths = new Set([...open.keys()].filter(path => markdownPath.test(path)));
  function visit(nodes: TreeNode[]) {
    for (const node of nodes) {
      if (node.isDir) visit(node.children);
      else if (markdownPath.test(node.relPath)) paths.add(node.relPath);
    }
  }
  visit(tree);
  const hits: ReferenceHit[] = [];
  for (const path of paths) {
    const text = open.get(path) ?? await read(path).catch(() => "");
    if (text.includes(symbol)) hits.push(...scanReferences(path, text, symbol));
  }
  return hits;
}
