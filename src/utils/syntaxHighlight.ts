import type { HighlightSpan, SyntaxNavRole } from "@/types/emde";
import {
  ASM_INTEL_SIZE_QUALIFIERS,
  ASM_KEIL_DIRECTIVES,
  LD_BUILTINS,
  LD_KEYWORDS,
  isAsmBranchMnemonic,
  isAsmLang,
  isAsmMnemonic,
  isAsmRegister,
  isLinkerLang,
} from "./asmLdShared";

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
  "__volatile",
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
function tokenizeAsmLine(text: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  let sol = true;
  let inBranchLine = false;

  const push = (t: string, kind: SyntaxTokenKind, trackable?: boolean) => {
    if (!t) return;
    out.push(trackable ? { text: t, kind, trackable } : { text: t, kind });
  };

  while (i < text.length) {
    const rest = text.slice(i);
    const ws = rest.match(/^\s+/);
    if (ws) {
      push(ws[0], "plain");
      i += ws[0].length;
      continue;
    }

    if (rest.startsWith("/*")) {
      const endIdx = rest.indexOf("*/", 2);
      const seg = endIdx >= 0 ? rest.slice(0, endIdx + 2) : rest;
      push(seg, "comment");
      i += seg.length;
      continue;
    }
    if (rest.startsWith("//") || rest.startsWith(";") || rest.startsWith("@")) {
      push(rest, "comment");
      break;
    }
    if (rest[0] === "#") {
      if (sol) {
        const pp = rest.match(/^#\s*(?:include|define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b/);
        if (pp) {
          push(pp[0], "preproc");
          i += pp[0].length;
          sol = false;
          continue;
        }
        push(rest, "comment");
        break;
      }
      if (/^#(?:\s|$|#)/.test(rest)) {
        push(rest, "comment");
        break;
      }
    }
    if (rest[0] === '"' || rest[0] === "'") {
      const m = rest.match(/^"(?:\\.|[^"\\])*"|^'(?:\\.|[^'\\])*'/);
      const seg = m ? m[0] : rest;
      push(seg, "string");
      i += seg.length;
      sol = false;
      continue;
    }
    const elfM = rest.match(/^%(?:function|object|progbits|nobits|tls_object|gnu_unique_object|common|notype)\b/i);
    if (elfM) {
      push(elfM[0], "builtin-type");
      i += elfM[0].length;
      sol = false;
      continue;
    }
    const relocM = rest.match(/^%(?:pcrel_hi|pcrel_lo|tprel_hi|tprel_lo|tprel_add|got_pcrel_hi|hi|lo)(?=\s*\()/i);
    if (relocM) {
      push(relocM[0], "preproc");
      i += relocM[0].length;
      sol = false;
      continue;
    }
    const attM = rest.match(/^%([A-Za-z_]\w*)/);
    if (attM) {
      push(attM[0], isAsmRegister(attM[1]) ? "parameter" : "builtin-type");
      i += attM[0].length;
      sol = false;
      continue;
    }
    const pipeM = rest.match(/^\|[^|\n]+\|/);
    if (pipeM) {
      push(pipeM[0], sol ? "function" : "variable");
      i += pipeM[0].length;
      sol = false;
      continue;
    }
    const keilOpM = rest.match(/^:(?:DEF|LAND|LOR|LNOT|EOR|AND|OR|NOT|SHL|SHR|MOD|BASE|INDEX|CC|LEN|CHR|STR|UPPERCASE|LOWERCASE):/i);
    if (keilOpM) {
      push(keilOpM[0], "operator");
      i += keilOpM[0].length;
      sol = false;
      continue;
    }
    if (sol) {
      const lblM = rest.match(/^(\.?[A-Za-z_][\w.$]*|\d+):/);
      if (lblM) {
        push(lblM[0], "function", !/^\d/.test(lblM[1]));
        i += lblM[0].length;
        sol = false;
        continue;
      }
    }
    const localRefM = rest.match(/^\d+[bf]\b/i);
    if (localRefM) {
      push(localRefM[0], "function");
      i += localRefM[0].length;
      sol = false;
      continue;
    }
    const dirM = rest.match(/^\.[A-Za-z_][\w.]*/);
    if (dirM) {
      push(dirM[0], "preproc");
      i += dirM[0].length;
      sol = false;
      continue;
    }
    const numM = rest.match(/^(?:[#=$]-?(?:0x[\da-f_]+|0b[01_]+|\d+)|0x[\da-f_]+|0b[01_]+|-?\d+(?:\.\d+)?|\$[\da-f]+|\d[\da-f]*h)\b/i);
    if (numM) {
      push(numM[0], "number");
      i += numM[0].length;
      sol = false;
      continue;
    }
    const wordM = rest.match(/^[A-Za-z_][\w.]*/);
    if (wordM) {
      const raw = wordM[0];
      const lower = raw.toLowerCase();
      if (sol && !ASM_KEIL_DIRECTIVES.has(lower) && /^\s+(?:PROC|EQU|SETA|SETL|SETS|MACRO|RN)\b/i.test(rest.slice(raw.length))) {
        push(raw, "function", true);
      } else if (sol && isAsmMnemonic(raw)) {
        if (isAsmBranchMnemonic(raw)) inBranchLine = true;
        push(raw, "keyword");
      } else if (isAsmRegister(raw)) {
        push(raw, "parameter");
      } else if (ASM_INTEL_SIZE_QUALIFIERS.has(lower)) {
        push(raw, "builtin-type");
      } else if (ASM_KEIL_DIRECTIVES.has(lower)) {
        push(raw, "preproc");
      } else if (isAsmMnemonic(raw)) {
        if (isAsmBranchMnemonic(raw)) inBranchLine = true;
        push(raw, "keyword");
      } else if (inBranchLine) {
        push(raw, "function", true);
      } else if (isUpperMacro(raw)) {
        push(raw, "preproc", true);
      } else {
        push(raw, "variable", true);
      }
      i += raw.length;
      sol = lower === "lock" || lower === "rep" || lower === "repz" || lower === "repnz";
      continue;
    }
    const opM = rest.match(/^[[\]{}(),!+\-*/=<>:&|^~#$]/);
    if (opM) {
      push(opM[0], "operator");
      i += 1;
      sol = false;
      continue;
    }
    push(rest[0], "plain");
    i += 1;
    sol = false;
  }

  return out;
}

function tokenizeLinkerLine(text: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;

  const push = (t: string, kind: SyntaxTokenKind, trackable?: boolean) => {
    if (!t) return;
    out.push(trackable ? { text: t, kind, trackable } : { text: t, kind });
  };

  while (i < text.length) {
    const rest = text.slice(i);
    const ws = rest.match(/^\s+/);
    if (ws) {
      push(ws[0], "plain");
      i += ws[0].length;
      continue;
    }
    if (rest.startsWith("/*")) {
      const endIdx = rest.indexOf("*/", 2);
      const seg = endIdx >= 0 ? rest.slice(0, endIdx + 2) : rest;
      push(seg, "comment");
      i += seg.length;
      continue;
    }
    if (rest.startsWith("//") || rest.startsWith(";")) {
      push(rest, "comment");
      break;
    }
    if (rest[0] === '"' || rest[0] === "'") {
      const m = rest.match(/^"(?:\\.|[^"\\])*"|^'(?:\\.|[^'\\])*'/);
      const seg = m ? m[0] : rest;
      push(seg, "string");
      i += seg.length;
      continue;
    }
    const attrM = rest.match(/^\+(?:RO(?:-CODE|-DATA)?|RW(?:-CODE|-DATA)?|ZI|FIRST|LAST|XO|ENTRY)\b/i);
    if (attrM) {
      push(attrM[0], "builtin-type");
      i += attrM[0].length;
      continue;
    }
    const secM = rest.match(/^\.[A-Za-z_][\w.*-]*/);
    if (secM) {
      push(secM[0], "property");
      i += secM[0].length;
      continue;
    }
    const numM = rest.match(/^(?:0x[\da-f_]+|0b[01_]+|\d+)(?:[kmg])?\b/i);
    if (numM) {
      push(numM[0], "number");
      i += numM[0].length;
      continue;
    }
    const wordM = rest.match(/^[A-Za-z_]\w*/);
    if (wordM) {
      const raw = wordM[0];
      const lower = raw.toLowerCase();
      if (LD_KEYWORDS.has(lower)) {
        push(raw, "keyword");
      } else if (LD_BUILTINS.has(lower)) {
        push(raw, "function");
      } else if (/^(?:r?w?x?|xrw|rx|rw|!w|!x)$/i.test(raw)) {
        push(raw, "builtin-type");
      } else if (isUpperMacro(raw)) {
        push(raw, "preproc", true);
      } else {
        push(raw, "variable", true);
      }
      i += raw.length;
      continue;
    }
    const opM = rest.match(/^[=<>!+\-*/&|^~?:;{}(),.]+/);
    if (opM) {
      push(opM[0], "operator");
      i += opM[0].length;
      continue;
    }
    push(rest[0], "plain");
    i += 1;
  }

  return out;
}

export function tokenizeCodeLine(
  text: string,
  lang = "c",
  scope?: CodeScopeHints
): SyntaxToken[] {
  const normLang = lang.trim().toLowerCase();
  if (normLang === "text" || normLang === "txt" || normLang === "plain") {
    return [{ text, kind: "plain" }];
  }
  if (isAsmLang(normLang)) {
    return tokenizeAsmLine(text);
  }
  if (isLinkerLang(normLang)) {
    return tokenizeLinkerLine(text);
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

      const isInlineAsmOperandAlias =
        !isMarkdown &&
        prevMeaningful?.text === "[" &&
        /^\]\s*"/.test(restTrimmed);

      if (isInlineAsmOperandAlias) {
        pushed = { text: tok, kind: "preproc" };
      } else if (isPreprocTarget) {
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

/**
 * Sub-highlights GCC/Clang/CMSIS/IAR inline-assembly template string interiors and Keil bare-brace
 * `__asm` bodies in Web-preview fallback, producing exact byte-offset `HighlightSpan[]` matching Rust.
 */
function pushInlineAsmTemplateSpans(
  code: string,
  startChar: number,
  endChar: number,
  charToByte: (c: number) => number,
  spans: HighlightSpan[]
): void {
  const raw = code.slice(startChar, endChar);
  const openRel = raw.indexOf('"');
  if (openRel < 0 || raw.length < 2) {
    spans.push({ startByte: charToByte(startChar), endByte: charToByte(endChar), kind: "string" });
    return;
  }
  const openPos = startChar + openRel;
  const closePos = code[endChar - 1] === '"' && endChar - 1 > openPos ? endChar - 1 : endChar;
  spans.push({ startByte: charToByte(startChar), endByte: charToByte(openPos + 1), kind: "string" });

  let i = openPos + 1;
  let stmtStart = true;
  let inBranch = false;

  const push = (s: number, e: number, kind: string, role?: SyntaxNavRole) => {
    if (e > s) {
      spans.push(
        role
          ? { startByte: charToByte(s), endByte: charToByte(e), kind, role }
          : { startByte: charToByte(s), endByte: charToByte(e), kind }
      );
    }
  };

  while (i < closePos) {
    const rest = code.slice(i, closePos);
    const ws = rest.match(/^\s+/);
    if (ws) {
      if (ws[0].includes("\n") || ws[0].includes("\r")) {
        stmtStart = true;
        inBranch = false;
      }
      i += ws[0].length;
      continue;
    }
    if (rest[0] === "\\" && rest.length >= 2) {
      push(i, i + 2, "operator");
      if (rest[1] === "n" || rest[1] === "r") {
        stmtStart = true;
        inBranch = false;
      }
      i += 2;
      continue;
    }
    if (rest.startsWith("/*")) {
      const endRel = rest.indexOf("*/", 2);
      const len = endRel >= 0 ? endRel + 2 : rest.length;
      push(i, i + len, "comment");
      i += len;
      continue;
    }
    if (rest.startsWith("//") || rest.startsWith("@")) {
      const cut = rest.search(/\\n|\n/);
      const len = cut >= 0 ? cut : rest.length;
      push(i, i + len, "comment");
      i += len;
      continue;
    }
    if (rest[0] === "%") {
      const m = rest.match(/^(?:%%[A-Za-z_]\w*|%%|%=|%[A-Za-z]?\[[^\]]+\]|%[A-Za-z]?\d+|%[A-Za-z_]\w*)/);
      if (m) {
        const tok = m[0];
        let kind = "preproc";
        if (tok === "%%") kind = "operator";
        else if (tok.startsWith("%%")) kind = isAsmRegister(tok.slice(2)) ? "parameter" : "preproc";
        else if (/^%(?:function|object|progbits|nobits|tls_object|common|notype)$/i.test(tok)) kind = "builtin-type";
        else if (/^%[A-Za-z_]\w*$/.test(tok) && isAsmRegister(tok.slice(1))) kind = "parameter";
        push(i, i + tok.length, kind);
        i += tok.length;
        stmtStart = false;
        continue;
      }
    }
    const dirM = rest.match(/^\.[A-Za-z_][\w.]*:?/);
    if (dirM) {
      const isLbl = dirM[0].endsWith(":");
      push(i, i + dirM[0].length, isLbl ? "function" : "preproc");
      i += dirM[0].length;
      stmtStart = isLbl;
      if (isLbl) inBranch = false;
      continue;
    }
    const numLblM = stmtStart ? rest.match(/^\d+:/) : null;
    if (numLblM) {
      push(i, i + numLblM[0].length, "function");
      i += numLblM[0].length;
      stmtStart = true;
      inBranch = false;
      continue;
    }
    const localRefM = inBranch ? rest.match(/^\d+[bf]\b/i) : null;
    if (localRefM) {
      push(i, i + localRefM[0].length, "function");
      i += localRefM[0].length;
      stmtStart = false;
      continue;
    }
    const numM = rest.match(/^(?:[#=$]-?(?:0x[\da-f_]+|0b[01_]+|\d+)|0x[\da-f_]+|0b[01_]+|\d+)\b/i);
    if (numM) {
      push(i, i + numM[0].length, "number", "number");
      i += numM[0].length;
      stmtStart = false;
      continue;
    }
    const wordM = rest.match(/^[A-Za-z_][\w.]*:?/);
    if (wordM) {
      const tok = wordM[0];
      if (stmtStart && tok.endsWith(":")) {
        push(i, i + tok.length - 1, "function", "symbol");
        push(i + tok.length - 1, i + tok.length, "operator");
        i += tok.length;
        stmtStart = true;
        inBranch = false;
        continue;
      }
      const rawWord = tok.endsWith(":") ? tok.slice(0, -1) : tok;
      const lower = rawWord.toLowerCase();
      let kind = "variable";
      let role: SyntaxNavRole | undefined = "symbol";
      if (stmtStart && isAsmMnemonic(rawWord)) {
        if (isAsmBranchMnemonic(rawWord)) inBranch = true;
        kind = "keyword";
        role = undefined;
      } else if (isAsmRegister(rawWord)) {
        kind = "parameter";
        role = undefined;
      } else if (ASM_INTEL_SIZE_QUALIFIERS.has(lower)) {
        kind = "builtin-type";
        role = undefined;
      } else if (ASM_KEIL_DIRECTIVES.has(lower)) {
        kind = "preproc";
        role = undefined;
      } else if (isAsmMnemonic(rawWord)) {
        if (isAsmBranchMnemonic(rawWord)) inBranch = true;
        kind = "keyword";
        role = undefined;
      } else if (inBranch) {
        kind = "function";
      } else if (isUpperMacro(rawWord)) {
        kind = "preproc";
      }
      push(i, i + rawWord.length, kind, role);
      i += rawWord.length;
      stmtStart = lower === "lock" || lower === "rep" || lower === "repz" || lower === "repnz";
      continue;
    }
    if (rest[0] === ";") {
      push(i, i + 1, "operator");
      i += 1;
      stmtStart = true;
      inBranch = false;
      continue;
    }
    if (/^[[\]{}(),!+\-*/=<>:&|^~#$]/.test(rest[0])) {
      push(i, i + 1, "operator");
      i += 1;
      continue;
    }
    i += 1;
  }

  if (closePos < endChar) {
    spans.push({ startByte: charToByte(closePos), endByte: charToByte(endChar), kind: "string" });
  }
}

function scanInlineAsmRegionsTs(code: string): {
  bareBlocks: Array<{ openBrace: number; closeBrace: number }>;
  templateStrings: Array<{ start: number; end: number }>;
} {
  const bareBlocks: Array<{ openBrace: number; closeBrace: number }> = [];
  const templateStrings: Array<{ start: number; end: number }> = [];
  if (!code.includes("asm") && !code.includes("ASM")) return { bareBlocks, templateStrings };

  const skipWsComments = (p: number): number => {
    while (p < code.length) {
      if (/\s/.test(code[p])) p++;
      else if (code[p] === "/" && code[p + 1] === "/") {
        const nl = code.indexOf("\n", p + 2);
        p = nl < 0 ? code.length : nl + 1;
      } else if (code[p] === "/" && code[p + 1] === "*") {
        const end = code.indexOf("*/", p + 2);
        p = end < 0 ? code.length : end + 2;
      } else break;
    }
    return p;
  };

  const findCloseBrace = (openPos: number): number => {
    let depth = 1;
    let p = openPos + 1;
    let inStr: string | null = null;
    while (p < code.length) {
      const ch = code[p];
      if (inStr) {
        if (ch === "\\") { p += 2; continue; }
        if (ch === inStr || ch === "\n") inStr = null;
        p++;
        continue;
      }
      if (ch === "/" && code[p + 1] === "/") {
        const nl = code.indexOf("\n", p + 2);
        p = nl < 0 ? code.length : nl + 1;
        continue;
      }
      if (ch === "/" && code[p + 1] === "*") {
        const end = code.indexOf("*/", p + 2);
        p = end < 0 ? code.length : end + 2;
        continue;
      }
      if (ch === ";") {
        const nl = code.indexOf("\n", p + 1);
        p = nl < 0 ? code.length : nl + 1;
        continue;
      }
      if (ch === '"' || ch === "'") { inStr = ch; p++; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return p;
      }
      p++;
    }
    return -1;
  };

  let i = 0;
  let lineStart = true;
  let onPreproc = false;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\n") { lineStart = true; onPreproc = false; i++; continue; }
    if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
    if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i + 2);
      i = nl < 0 ? code.length : nl;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 ? code.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < code.length && code[i] !== "\n") {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === q) { i++; break; }
        i++;
      }
      lineStart = false;
      continue;
    }
    if (lineStart && ch === "#") { onPreproc = true; lineStart = false; i++; continue; }
    lineStart = false;

    if (/[A-Za-z_]/.test(ch)) {
      const s = i;
      i++;
      while (i < code.length && /\w/.test(code[i])) i++;
      if (onPreproc) continue;
      const w = code.slice(s, i);
      if (!["asm", "__asm", "__asm__", "__ASM", "__ASM__"].includes(w)) continue;

      let p = skipWsComments(i);
      let sawQual = false;
      while (p < code.length && /[A-Za-z_]/.test(code[p])) {
        const qs = p;
        let qe = p + 1;
        while (qe < code.length && /\w/.test(code[qe])) qe++;
        const qw = code.slice(qs, qe);
        if (["volatile", "__volatile__", "__volatile", "inline", "goto"].includes(qw)) {
          sawQual = true;
          p = skipWsComments(qe);
          continue;
        }
        break;
      }
      if (p >= code.length) continue;

      if (code[p] === "(") {
        let q = skipWsComments(p + 1);
        while (q < code.length && code[q] === '"') {
          const ss = q;
          q++;
          while (q < code.length) {
            if (code[q] === "\\") { q += 2; continue; }
            if (code[q] === '"') { q++; break; }
            q++;
          }
          templateStrings.push({ start: ss, end: q });
          q = skipWsComments(q);
        }
        continue;
      }

      if (code[p] === "{") {
        const close = findCloseBrace(p);
        if (close > p) {
          bareBlocks.push({ openBrace: p, closeBrace: close });
          i = close + 1;
          continue;
        }
      }

      if (!sawQual && (w === "__asm" || w === "__ASM")) {
        let scan = p;
        let sawParen = false;
        let pDepth = 0;
        let openPos = -1;
        const limit = Math.min(code.length, p + 320);
        while (scan < limit) {
          if (code[scan] === ";" && pDepth === 0) break;
          if (code[scan] === "(") { sawParen = true; pDepth++; }
          else if (code[scan] === ")") pDepth--;
          else if (code[scan] === "{" && sawParen && pDepth === 0) { openPos = scan; break; }
          scan++;
        }
        if (openPos >= 0) {
          const close = findCloseBrace(openPos);
          if (close > openPos) {
            bareBlocks.push({ openBrace: openPos, closeBrace: close });
            i = close + 1;
            continue;
          }
        }
      }
      continue;
    }
    i++;
  }
  return { bareBlocks, templateStrings };
}

/** Deterministic Web-mode C/C++ highlighter with full multi-dialect inline-assembly parity. */
export function highlightCLikeWithInlineAsm(language: string, code: string): HighlightSpan[] {
  const scope = collectCodeScopes(code);
  const utf16ToByte = new Uint32Array(code.length + 1);
  let byteCursor = 0;
  for (let i = 0; i < code.length; ) {
    const cp = code.codePointAt(i)!;
    const bytes = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    utf16ToByte[i] = byteCursor;
    if (cp > 65535) utf16ToByte[i + 1] = byteCursor;
    byteCursor += bytes;
    i += cp > 65535 ? 2 : 1;
  }
  utf16ToByte[code.length] = byteCursor;
  const charToByte = (c: number) => utf16ToByte[Math.min(c, code.length)];

  const { bareBlocks, templateStrings } = scanInlineAsmRegionsTs(code);
  const templateByStart = new Map<number, number>();
  for (const ts of templateStrings) templateByStart.set(ts.start, ts.end);

  const isCharInBareAsm = (c: number) =>
    bareBlocks.some((b) => c > b.openBrace && c < b.closeBrace);

  const spans: HighlightSpan[] = [];
  const lines = code.split("\n");
  let lineCharOffset = 0;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const lineStartChar = lineCharOffset;
    const lineEndChar = lineStartChar + line.length;
    lineCharOffset = lineEndChar + 1;

    if (line.length === 0) continue;

    // Entire line inside a Keil bare-brace `__asm` body
    if (isCharInBareAsm(lineStartChar) && isCharInBareAsm(lineEndChar - 1)) {
      const asmToks = tokenizeAsmLine(line);
      let pos = lineStartChar;
      for (const tok of asmToks) {
        const end = pos + tok.text.length;
        if (tok.kind !== "plain" && end > pos) {
          const mapped = tok.kind === "macro" ? "preproc" : tok.kind === "ident" ? "variable" : tok.kind;
          const role: SyntaxNavRole | undefined = tok.trackable
            ? "symbol"
            : tok.kind === "number"
              ? "number"
              : undefined;
          spans.push(
            role
              ? { startByte: charToByte(pos), endByte: charToByte(end), kind: mapped, role }
              : { startByte: charToByte(pos), endByte: charToByte(end), kind: mapped }
          );
        }
        pos = end;
      }
      continue;
    }

    const isIncludeLine = /^\s*#\s*include\b/.test(line);
    const tokens = tokenizeCodeLine(line, language, scope);
    let pos = lineStartChar;
    for (const tok of tokens) {
      const end = pos + tok.text.length;
      if (tok.kind === "string" && templateByStart.get(pos) === end) {
        pushInlineAsmTemplateSpans(code, pos, end, charToByte, spans);
      } else if (tok.kind !== "plain" && end > pos) {
        const mappedKind =
          tok.kind === "macro" ? "preproc" : tok.kind === "ident" ? "variable" : tok.kind;
        let role: SyntaxNavRole | undefined;
        if (isIncludeLine && tok.kind === "string") {
          role = "include";
        } else if (tok.kind === "number") {
          role = "number";
        } else if (tok.trackable) {
          role = "symbol";
        }
        spans.push(
          role
            ? { startByte: charToByte(pos), endByte: charToByte(end), kind: mappedKind, role }
            : { startByte: charToByte(pos), endByte: charToByte(end), kind: mappedKind }
        );
      }
      pos = end;
    }
  }

  spans.sort((a, b) => a.startByte - b.startByte || a.endByte - b.endByte);
  const cleaned: HighlightSpan[] = [];
  let lastEnd = 0;
  for (const s of spans) {
    if (s.startByte >= lastEnd && s.endByte > s.startByte) {
      lastEnd = s.endByte;
      cleaned.push(s);
    }
  }
  return cleaned;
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
