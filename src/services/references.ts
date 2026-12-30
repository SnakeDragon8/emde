import { markdownPath } from "./fileLanguage";
import type { ContextMenuAction } from "@/types/emde";
import {
  isAsmLang,
  isAsmLocalLabel,
  isLinkerLang,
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
  state?: "loading" | "ready" | "error";
  status?: string;
}

export type FindReferences = (query: ReferenceQuery) => void;

export function referenceShortcut(e: KeyboardEvent) {
  return e.key === "F12" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing;
}

export function referenceAction(query: ReferenceQuery, find: FindReferences): ContextMenuAction {
  return { id: "find-references", label: "查找引用", shortcut: "Shift+F12", run: () => find(query) };
}

const keywords = new Set(
  (
    "alignas alignof and asm auto bool break case catch char char8_t char16_t char32_t class const constexpr consteval constinit const_cast continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept nullptr operator or private protected public register reinterpret_cast return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while restrict typeof _Bool _Alignas _Alignof _Atomic _Noreturn _Static_assert _Thread_local __attribute__ __attribute __packed __weak __inline __inline__ __forceinline __asm __asm__ __volatile__ __const__ __restrict __restrict__ __typeof __typeof__ __alignof __alignof__ __extension__ __declspec __noreturn __align"
  ).split(" ")
);
export const cLanguage = /^(?:c|h|cc|cpp|c\+\+|cxx|hpp|hh|hxx|inc|inl)$/i;
export const navigableCodeLanguage =
  /^(?:c|h|cc|cpp|c\+\+|cxx|hpp|hh|hxx|inc|inl|asm|s|a51|armasm|gas|ld|lds|linker|icf|sct)$/i;

// Mask literals, comments and directive names without shifting UTF-16 offsets for cursor word lookup.
function mask(code: string, lang = "c") {
  if (isAsmLang(lang)) {
    return code.replace(
      /\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|;[^\n]*|@[^\n]*|^\s*#\s*(?:include\b[^\n]*|(?:define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b)|(?:^|(?<=\S))[ \t]*#(?:\s|#|$)[^\n]*|^\s*#[^\n]*|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
      (part) => part.replace(/[^\r\n]/g, " ")
    );
  }
  if (isLinkerLang(lang)) {
    return code.replace(
      /\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|;[^\n]*|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
      (part) => part.replace(/[^\r\n]/g, " ")
    );
  }
  return code.replace(
    /\b(?:u8|[LuU])?R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|(?![\s\S]))|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|^\s*#\s*(?:include\b[^\n]*|\w+)|"(?:\\.|[^"\\\n])*(?:"|$)|'(?:\\.|[^'\\\n])*(?:'|$)/gm,
    (part) => part.replace(/[^\r\n]/g, " ")
  );
}

/** Extract the navigable identifier under `pos` (UTF-16 offset) for Ctrl+Hover / Shift+F12 triggers. */
export function identifierAt(code: string, pos: number, lang = "c") {
  if (pos < 0 || pos > code.length) return null;
  const clean = mask(code, lang);
  let start = pos;
  let end = pos;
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
  if (start > 0 && code[start - 1] === "[" && /^\]\s*"/.test(code.slice(end))) {
    return null;
  }
  return { symbol, start };
}
