/**
 * Dedicated stateful CodeMirror 6 StreamLanguage grammars & structural fold services
 * for embedded-development file formats without official Lezer packages.
 *
 * Loaded lazily on demand via `deferredLanguage(...)` in `treeSitterPlugin.ts`
 * so zero bytes are added to the initial startup bundle.
 */

import type { Extension } from "@codemirror/state";
import { Language, StreamLanguage, foldService, type StringStream } from "@codemirror/language";
import {
  ASM_INTEL_SIZE_QUALIFIERS,
  ASM_KEIL_DIRECTIVES,
  LD_BUILTINS,
  LD_KEYWORDS,
  isAsmBranchMnemonic,
  isAsmMnemonic,
  isAsmRegister,
} from "@/utils/asmLdShared";

/* ==================== Shared Folding Helpers ==================== */

const indentFoldService = foldService.of(({ doc }, start, end) => {
  const line = doc.lineAt(start);
  const indent = line.text.search(/\S/);
  if (indent < 0) return null;
  let to = end;
  for (let n = line.number + 1; n <= doc.lines; n++) {
    const next = doc.line(n);
    const depth = next.text.search(/\S/);
    if (depth === -1) continue;
    if (depth <= indent) break;
    to = next.to;
  }
  return to > end ? { from: end, to } : null;
});

const braceFoldService = foldService.of(({ doc }, start, end) => {
  const line = doc.lineAt(start);
  const text = line.text;
  let delta = 0;
  let inStr: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === "\\" && i + 1 < text.length) i++;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") break;
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  if (delta <= 0) return null;

  let depth = delta;
  for (let n = line.number + 1; n <= doc.lines; n++) {
    const cur = doc.line(n);
    const t = cur.text;
    inStr = null;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (inStr) {
        if (ch === "\\" && i + 1 < t.length) i++;
        else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "/" && t[i + 1] === "/") break;
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          return cur.to > end ? { from: end, to: cur.to } : null;
        }
      }
    }
  }
  return null;
});

const sectionFoldService = foldService.of(({ doc }, start, end) => {
  const line = doc.lineAt(start);
  if (!/^\s*\[/.test(line.text)) return null;
  let to = end;
  for (let n = line.number + 1; n <= doc.lines; n++) {
    const next = doc.line(n);
    if (/^\s*\[/.test(next.text)) break;
    if (next.text.trim().length > 0) to = next.to;
  }
  return to > end ? { from: end, to } : null;
});

function createKeywordPairFoldService(
  pairs: ReadonlyArray<{ open: RegExp; close: RegExp }>
): Extension {
  return foldService.of(({ doc }, start, end) => {
    const line = doc.lineAt(start);
    const trimmed = line.text.trim();
    const matched = pairs.find((p) => p.open.test(trimmed) && !p.close.test(trimmed));
    if (!matched) return null;

    let depth = 1;
    for (let n = line.number + 1; n <= doc.lines; n++) {
      const cur = doc.line(n);
      const t = cur.text.trim();
      if (matched.open.test(t) && !matched.close.test(t)) depth++;
      else if (matched.close.test(t)) {
        depth--;
        if (depth === 0) {
          return cur.to > end ? { from: end, to: cur.to } : null;
        }
      }
    }
    return null;
  });
}

/* ==================== Shared Lexer Helpers ==================== */

function consumeCBlockComment(stream: StringStream, state: { inBlockComment: boolean }): string {
  while (!stream.eol()) {
    if (stream.match("*/")) {
      state.inBlockComment = false;
      break;
    }
    stream.next();
  }
  return "comment";
}

function consumeQuotedString(stream: StringStream, quote: '"' | "'"): string {
  stream.next();
  while (!stream.eol()) {
    const ch = stream.next();
    if (ch === "\\") {
      stream.next();
    } else if (ch === quote) {
      break;
    }
  }
  return "string";
}

/* ==================== 1. Assembly (ARM/Thumb GAS & Keil ARMASM, RISC-V, x86, 8051) ==================== */

const ASM_ELF_TYPE_RE = /^%(?:function|object|progbits|nobits|tls_object|gnu_unique_object|common|notype)\b/i;
const ASM_RISCV_RELOC_RE = /^%(?:pcrel_hi|pcrel_lo|tprel_hi|tprel_lo|tprel_add|got_pcrel_hi|tls_ie_pcrel_hi|tls_gd_pcrel_hi|hi|lo)(?=\s*\()/i;
const ASM_KEIL_OP_RE = /^:(?:DEF|LAND|LOR|LNOT|EOR|AND|OR|NOT|SHL|SHR|MOD|BASE|INDEX|CC|LEN|CHR|STR|UPPERCASE|LOWERCASE):/i;

function createAsmExtension(): Extension[] {
  const lang = StreamLanguage.define<{ inBlockComment: boolean; inBranchLine: boolean; stmtStart: boolean }>({
    startState: () => ({ inBlockComment: false, inBranchLine: false, stmtStart: true }),
    token(stream, state) {
      if (state.inBlockComment) return consumeCBlockComment(stream, state);
      const sol = stream.sol();
      if (sol) {
        state.inBranchLine = false;
        state.stmtStart = true;
      }
      if (stream.eatSpace()) return null;

      if (stream.match("/*")) {
        state.inBlockComment = true;
        return consumeCBlockComment(stream, state);
      }
      if (stream.match("//") || stream.match(";") || stream.match("@")) {
        stream.skipToEnd();
        return "comment";
      }
      // `#`: C preprocessor at start of line in `.S`, otherwise RISC-V/GAS `#` line comment
      // (while preserving ARM `#0x20` / `#16` / `#CONST` / `#(expr)` immediate prefix mid-line!)
      if (stream.peek() === "#") {
        if (sol) {
          if (stream.match(/^#\s*(?:include|define|undef|ifdef|ifndef|if|elif|else|endif|pragma|error|warning|line)\b/)) {
            return "meta";
          }
          stream.skipToEnd();
          return "comment";
        }
        if (stream.match(/^#(?:\s|$|#)/)) {
          stream.skipToEnd();
          return "comment";
        }
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      // ELF symbol/section types (`%function`, `%object`, `%progbits`, `%nobits`)
      if (stream.match(ASM_ELF_TYPE_RE)) {
        return "atom";
      }
      // RISC-V relocation modifiers (`%hi(...)`, `%lo(...)`, `%pcrel_hi(...)`)
      if (stream.match(ASM_RISCV_RELOC_RE)) {
        return "meta";
      }
      // AT&T x86/x64 register (`%eax`, `%rax`, `%rsp`, `%xmm0`, ...)
      const attReg = stream.match(/^%([A-Za-z_]\w*)/);
      if (attReg) {
        const regName = typeof attReg === "boolean" ? stream.current().slice(1) : attReg[1];
        if (isAsmRegister(regName)) return "variableName.special";
        return "atom";
      }
      // Keil pipe-quoted symbol (`|Image$$RW_IRAM1$$ZI$$Base|`, `|.text|`)
      if (stream.match(/^\|[^|\n]+\|/)) {
        if (sol || stream.match(/^\s*(?::|PROC\b|EQU\b)/i, false)) {
          return "labelName";
        }
        return state.inBranchLine ? "variableName.function" : "variableName";
      }
      // Keil assembler colon operators (`:DEF:`, `:LAND:`, `:SHL:`, `:SHR:`, `:MOD:`)
      if (stream.match(ASM_KEIL_OP_RE)) {
        return "operator";
      }
      // Label definition (e.g. `Reset_Handler:`, `.Lloop:`, `1:`)
      if (sol && stream.match(/^(?:\.?[A-Za-z_][\w.$]*|\d+):/)) {
        state.stmtStart = true;
        return "labelName";
      }
      // Numeric local forward/backward branch target (`1b`, `2f`)
      if (stream.match(/^\d+[bf]\b/i)) {
        return state.inBranchLine ? "variableName.function" : "labelName";
      }
      // GAS directive (`.syntax`, `.section`, `.thumb_func`, `.word`, ...)
      if (stream.match(/^\.[A-Za-z_][\w.]*/)) {
        return "meta";
      }
      // Immediate or numeric literal (`#0x20000000`, `=0xE000ED00`, `$0x10`, `0xFF`, `0b1010`, `0FFh`)
      // Note: `=symbol` leaves `=` for operator + `symbol` for variableName!
      if (stream.match(/^(?:[#=$]-?(?:0x[\da-f_]+|0b[01_]+|\d+)|0x[\da-f_]+|0b[01_]+|-?\d+(?:\.\d+)?|\$[\da-f]+|\d[\da-f]*h)\b/i)) {
        return "number";
      }
      // Register / mnemonic / Keil directive / Intel qualifier / branch target / symbol
      const wordMatch = stream.match(/^[A-Za-z_][\w.]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        const lower = raw.toLowerCase();
        const atOpcodePos = state.stmtStart;
        state.stmtStart = lower === "lock" || lower === "rep" || lower === "repz" || lower === "repnz";
        // Keil column-0 label followed by `PROC` / `EQU` / `MACRO` / `RN`
        if (sol && !ASM_KEIL_DIRECTIVES.has(lower) && stream.match(/^\s+(?:PROC|EQU|SETA|SETL|SETS|MACRO|RN)\b/i, false)) {
          return "labelName";
        }
        if (atOpcodePos && isAsmMnemonic(raw)) {
          if (isAsmBranchMnemonic(raw)) state.inBranchLine = true;
          return "keyword";
        }
        if (isAsmRegister(raw)) return "variableName.special";
        if (ASM_INTEL_SIZE_QUALIFIERS.has(lower)) return "typeName.standard";
        if (ASM_KEIL_DIRECTIVES.has(lower)) return "meta";
        if (isAsmMnemonic(raw)) {
          if (isAsmBranchMnemonic(raw)) state.inBranchLine = true;
          return "keyword";
        }
        if (state.inBranchLine) return "variableName.function";
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) return "macroName";
        return "variableName";
      }
      if (stream.match(/^[[\]{}(),!+\-*/=<>:&|^~#$]/)) return "operator";
      stream.next();
      return null;
    },
  });

  const blockFold = createKeywordPairFoldService([
    { open: /\bPROC\b/i, close: /\bENDP\b/i },
    { open: /^\.macro\b|\bMACRO\b/i, close: /^\.endm\b|\bMEND\b/i },
  ]);
  return [lang, blockFold, indentFoldService];
}

/* ==================== 2. Linker Scripts (GCC LD / Keil Scatter / IAR ICF) ==================== */

function createLinkerExtension(): Extension[] {
  const lang = StreamLanguage.define<{ inBlockComment: boolean }>({
    startState: () => ({ inBlockComment: false }),
    token(stream, state) {
      if (state.inBlockComment) return consumeCBlockComment(stream, state);
      const sol = stream.sol();
      if (stream.eatSpace()) return null;

      if (stream.match("/*")) {
        state.inBlockComment = true;
        return consumeCBlockComment(stream, state);
      }
      if (stream.match("//") || (sol && stream.match(";"))) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      // Keil scatter section attributes (+RO, +RW, +ZI, +FIRST, +LAST)
      if (stream.match(/^\+(?:RO(?:-CODE|-DATA)?|RW(?:-CODE|-DATA)?|ZI|FIRST|LAST|XO|ENTRY)\b/i)) {
        return "atom";
      }
      // Section names (.text, .isr_vector, .bss*, .ARM.exidx)
      if (stream.match(/^\.[A-Za-z_][\w.*-]*/)) {
        return "propertyName";
      }
      // Hex / decimal addresses & K/M/G capacities
      if (stream.match(/^(?:0x[\da-f_]+|0b[01_]+|\d+)(?:[kmg])?\b/i)) {
        return "number";
      }
      const wordMatch = stream.match(/^[A-Za-z_][\w]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        const lower = raw.toLowerCase();
        if (stream.match(/^\s*(?=\()/, false) && LD_BUILTINS.has(lower)) {
          return "variableName.function";
        }
        if (LD_KEYWORDS.has(lower)) return "keyword";
        if (LD_BUILTINS.has(lower)) return "variableName.function";
        if (/^[rwx!]{1,4}$/i.test(raw) && /^(?:r?w?x?|!w|!x)$/i.test(raw)) return "atom";
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) return "macroName";
        return "variableName";
      }
      if (stream.match(/^[=<>!+\-*/&|^~?:;{}(),]+/)) return "operator";
      stream.next();
      return null;
    },
  });

  return [lang, braceFoldService, indentFoldService];
}

/* ==================== 3. CMake (CMakeLists.txt / *.cmake) ==================== */

const CMAKE_CONTROL_CMDS = new Set([
  "if", "elseif", "else", "endif", "foreach", "endforeach", "while", "endwhile",
  "function", "endfunction", "macro", "endmacro", "block", "endblock", "return", "break", "continue",
]);

const CMAKE_ATOMS = new Set([
  "PRIVATE", "PUBLIC", "INTERFACE", "STATIC", "SHARED", "MODULE", "OBJECT", "IMPORTED", "ALIAS",
  "REQUIRED", "QUIET", "OPTIONAL", "COMPONENTS", "CONFIG", "PATHS", "HINTS", "CACHE", "FORCE",
  "PARENT_SCOPE", "FATAL_ERROR", "STATUS", "WARNING", "AUTHOR_WARNING", "SEND_ERROR", "DEPRECATION",
  "APPEND", "PREPEND", "REMOVE_ITEM", "MATCHES", "STREQUAL", "STRLESS", "STRGREATER",
  "VERSION_LESS", "VERSION_GREATER", "VERSION_EQUAL", "VERSION_GREATER_EQUAL", "VERSION_LESS_EQUAL",
  "AND", "OR", "NOT", "DEFINED", "TARGET", "EXISTS", "IS_DIRECTORY", "IN_LIST", "RANGE", "ITEMS", "ZIP_LISTS",
  "ON", "OFF", "TRUE", "FALSE", "YES", "NO",
  "PROPERTIES", "COMPILE_OPTIONS", "COMPILE_DEFINITIONS", "INCLUDE_DIRECTORIES", "LINK_OPTIONS",
  "OUTPUT", "COMMAND", "DEPENDS", "WORKING_DIRECTORY", "COMMENT", "ALL", "GLOB", "GLOB_RECURSE",
  "CONFIGURE_DEPENDS", "DESTINATION", "TARGETS", "FILES", "DIRECTORY", "LANGUAGES", "VERSION", "DESCRIPTION",
  "BEFORE", "AFTER", "SYSTEM", "POST_BUILD", "PRE_BUILD", "PRE_LINK", "BYPRODUCTS",
]);

function createCmakeExtension(): Extension[] {
  const lang = StreamLanguage.define<{ inBracketComment: boolean }>({
    startState: () => ({ inBracketComment: false }),
    token(stream, state) {
      if (state.inBracketComment) {
        while (!stream.eol()) {
          if (stream.match("]]")) {
            state.inBracketComment = false;
            break;
          }
          stream.next();
        }
        return "comment";
      }
      if (stream.eatSpace()) return null;

      if (stream.match("#[[")) {
        state.inBracketComment = true;
        return "comment";
      }
      if (stream.match("#")) {
        stream.skipToEnd();
        return "comment";
      }
      // Generator expressions $<...> and variable expansions ${...} / $ENV{...}
      if (stream.match(/^\$(?:(?:ENV|CACHE)?\{[^}]+\}|<[^>]+>)/)) {
        return "variableName.special";
      }
      if (stream.peek() === '"') {
        return consumeQuotedString(stream, '"');
      }
      if (stream.match(/^(?:0x[\da-f]+|\d+(?:\.\d+)*)\b/i)) {
        return "number";
      }
      const wordMatch = stream.match(/^[A-Za-z_][\w.-]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        const lower = raw.toLowerCase();
        if (stream.match(/^\s*(?=\()/, false)) {
          return CMAKE_CONTROL_CMDS.has(lower) ? "controlKeyword" : "variableName.function";
        }
        if (CMAKE_ATOMS.has(raw)) return "atom";
        if (/^CMAKE_[A-Z0-9_]+$/.test(raw)) return "macroName";
        return "variableName";
      }
      if (stream.match(/^[()[\]{}=:;,+-]+/)) return "operator";
      stream.next();
      return null;
    },
  });

  const blockFold = createKeywordPairFoldService([
    { open: /^if\s*\(/i, close: /^endif\s*\(/i },
    { open: /^foreach\s*\(/i, close: /^endforeach\s*\(/i },
    { open: /^while\s*\(/i, close: /^endwhile\s*\(/i },
    { open: /^function\s*\(/i, close: /^endfunction\s*\(/i },
    { open: /^macro\s*\(/i, close: /^endmacro\s*\(/i },
    { open: /^block\s*\(/i, close: /^endblock\s*\(/i },
  ]);
  return [lang, blockFold, indentFoldService];
}

/* ==================== 4. Makefile (Makefile / *.mk / *.mak) ==================== */

const MAKE_DIRECTIVES = new Set([
  "ifeq", "ifneq", "ifdef", "ifndef", "else", "endif", "include", "-include", "sinclude",
  "define", "endef", "export", "unexport", "override", "private", "vpath",
]);

function createMakefileExtension(): Extension[] {
  const lang = StreamLanguage.define({
    token(stream) {
      const sol = stream.sol();
      // Recipe line starting with TAB
      if (sol && stream.peek() === "\t") {
        stream.eatSpace();
        if (stream.match(/^[@+-]/)) return "operator";
        return null;
      }
      if (stream.eatSpace()) return null;

      if (stream.match("#")) {
        stream.skipToEnd();
        return "comment";
      }
      // Special built-in targets (.PHONY, .DEFAULT_GOAL, .SILENT, ...)
      if (sol && stream.match(/^\.(?:PHONY|SUFFIXES|DEFAULT|DEFAULT_GOAL|PRECIOUS|INTERMEDIATE|SECONDARY|DELETE_ON_ERROR|IGNORE|SILENT|EXPORT_ALL_VARIABLES|NOTPARALLEL|ONESHELL)\b/)) {
        return "meta";
      }
      // Directives at start of line
      if (sol) {
        const dir = stream.match(/^-?(?:ifeq|ifneq|ifdef|ifndef|else|endif|include|sinclude|define|endef|export|unexport|override|private|vpath)\b/);
        if (dir) return "controlKeyword";
        // Variable assignment (VAR := / = / ?= / +=)
        if (stream.match(/^[A-Za-z_][\w.-]*(?=\s*(?::=|::=|\?=|\+=|=))/)) {
          return "propertyName";
        }
        // Target rule (target: ...)
        if (stream.match(/^[A-Za-z0-9_./%-]+(?=\s*:(?!=))/)) {
          return "labelName";
        }
      }
      // Variable / function / automatic variable references
      if (stream.match(/^\$(?:\([^)]+\)|\{[^}]+\}|[@<^?*+%$]|\w)/)) {
        return "variableName.special";
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      if (stream.match(/^(?:0x[\da-f]+|\d+)\b/i)) return "number";
      const wordMatch = stream.match(/^[A-Za-z_][\w.-]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        if (MAKE_DIRECTIVES.has(raw)) return "controlKeyword";
        return "variableName";
      }
      if (stream.match(/^(?:::=|:=|\?=|\+=|[=:|;&>+-])/)) return "operator";
      stream.next();
      return null;
    },
  });

  const blockFold = createKeywordPairFoldService([
    { open: /^(?:ifeq|ifneq|ifdef|ifndef)\b/, close: /^endif\b/ },
    { open: /^define\b/, close: /^endef\b/ },
  ]);
  return [lang, blockFold, indentFoldService];
}

/* ==================== 5. Device Tree (DTS / DTSI) ==================== */

function createDtsExtension(): Extension[] {
  const lang = StreamLanguage.define<{ inBlockComment: boolean }>({
    startState: () => ({ inBlockComment: false }),
    token(stream, state) {
      if (state.inBlockComment) return consumeCBlockComment(stream, state);
      const sol = stream.sol();
      if (stream.eatSpace()) return null;

      if (stream.match("/*")) {
        state.inBlockComment = true;
        return consumeCBlockComment(stream, state);
      }
      if (stream.match("//")) {
        stream.skipToEnd();
        return "comment";
      }
      if (sol && stream.match(/^#\s*[A-Za-z_]\w*/)) return "meta";
      // DTS directives (/dts-v1/, /plugin/, /memreserve/, /delete-node/, /delete-property/, /include/)
      if (stream.match(/^\/(?:dts-v1|plugin|memreserve|delete-node|delete-property|include|omit-if-no-ref|bits)\//)) {
        return "meta";
      }
      if (stream.peek() === '"') return consumeQuotedString(stream, '"');
      // Phandle reference (&usart1, &{/soc/...})
      if (stream.match(/^&(?:\{[^}]+\}|[A-Za-z_][\w-]*)/)) return "atom";
      // Node label (usart1:)
      if (stream.match(/^[A-Za-z_][\w-]*(?=\s*:)/)) return "labelName";
      // Unit address (@40011000)
      if (stream.match(/^@[\da-f]+/i)) return "number";
      // Hex/decimal literals
      if (stream.match(/^(?:0x[\da-f]+|0b[01]+|\d+)\b/i)) return "number";
      // Property assignment (compatible = ..., status = ...)
      if (stream.match(/^[A-Za-z_#][\w,#-]*(?=\s*[=;])/)) return "propertyName";
      // Node name before `{`
      if (stream.match(/^[A-Za-z_][\w-]*(?=(?:@[\da-f]+)?\s*\{)/i)) return "typeName";
      const wordMatch = stream.match(/^[A-Za-z_][\w-]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) return "macroName";
        return "variableName";
      }
      if (stream.match(/^[<>{}[\]();,=:/&|+-]/)) return "operator";
      stream.next();
      return null;
    },
  });

  return [lang, braceFoldService, indentFoldService];
}

/* ==================== 6. Kconfig / defconfig / .config ==================== */

const KCONFIG_KEYWORDS = new Set([
  "config", "menuconfig", "choice", "endchoice", "comment", "menu", "endmenu", "if", "endif",
  "source", "rsource", "osource", "orsource", "mainmenu",
  "def_bool", "def_tristate", "bool", "tristate", "string", "hex", "int",
  "prompt", "default", "depends", "on", "select", "imply", "visible", "range", "option",
  "help", "modules", "allnoconfig_y", "defconfig_list", "env", "optional",
]);

function createKconfigExtension(): Extension[] {
  const lang = StreamLanguage.define<{ inHelp: boolean; helpIndent: number }>({
    startState: () => ({ inHelp: false, helpIndent: 0 }),
    token(stream, state) {
      if (stream.sol()) {
        const indent = stream.indentation();
        if (state.inHelp) {
          if (stream.eol() || indent > state.helpIndent) {
            stream.skipToEnd();
            return "comment";
          }
          state.inHelp = false;
        }
      }
      if (stream.eatSpace()) return null;

      if (stream.match("#")) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      if (stream.match(/^(?:0x[\da-f]+|\d+)\b/i)) return "number";

      const wordMatch = stream.match(/^[A-Za-z_][\w-]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        if (raw === "help") {
          state.inHelp = true;
          state.helpIndent = stream.indentation();
          return "keyword";
        }
        if (KCONFIG_KEYWORDS.has(raw)) return "keyword";
        if (raw === "y" || raw === "m" || raw === "n") return "bool";
        if (/^[A-Z][A-Z0-9_]{1,}$/.test(raw)) return "macroName";
        return "variableName";
      }
      if (stream.match(/^(?:&&|\|\||!=|==|<=|>=|[=!<>&|()]+)/)) return "operator";
      stream.next();
      return null;
    },
  });

  const blockFold = createKeywordPairFoldService([
    { open: /^menu\b/, close: /^endmenu\b/ },
    { open: /^choice\b/, close: /^endchoice\b/ },
    { open: /^if\b/, close: /^endif\b/ },
  ]);
  return [lang, blockFold, indentFoldService];
}

/* ==================== 7. Verilog / SystemVerilog ==================== */

const VERILOG_TYPES = new Set([
  "wire", "reg", "logic", "bit", "byte", "shortint", "int", "longint", "integer",
  "real", "shortreal", "realtime", "time", "string", "void", "tri", "tri0", "tri1",
  "wand", "wor", "uwire", "signed", "unsigned", "enum", "struct", "union", "typedef", "packed",
]);

const VERILOG_KEYWORDS = new Set([
  "module", "endmodule", "interface", "endinterface", "package", "endpackage", "program", "endprogram",
  "input", "output", "inout", "ref", "parameter", "localparam", "defparam", "genvar",
  "assign", "always", "always_ff", "always_comb", "always_latch", "initial", "final",
  "begin", "end", "if", "else", "case", "casex", "casez", "unique", "priority", "default", "endcase",
  "for", "while", "do", "repeat", "forever", "foreach", "return", "break", "continue",
  "function", "endfunction", "task", "endtask", "generate", "endgenerate",
  "posedge", "negedge", "edge", "or", "and", "not", "import", "export", "modport",
  "clocking", "endclocking", "assert", "property", "sequence", "cover", "disable", "iff",
  "automatic", "static", "const", "extern", "virtual", "class", "endclass", "extends", "new", "this", "super", "null",
]);

function createVerilogExtension(): Extension[] {
  const lang = StreamLanguage.define<{ inBlockComment: boolean }>({
    startState: () => ({ inBlockComment: false }),
    token(stream, state) {
      if (state.inBlockComment) return consumeCBlockComment(stream, state);
      if (stream.eatSpace()) return null;

      if (stream.match("/*")) {
        state.inBlockComment = true;
        return consumeCBlockComment(stream, state);
      }
      if (stream.match("//")) {
        stream.skipToEnd();
        return "comment";
      }
      // Compiler directives (`define, `ifdef, `timescale, `MACRO)
      if (stream.match(/^`[A-Za-z_]\w*/)) return "meta";
      // System tasks/functions ($display, $clog2, $finish)
      if (stream.match(/^\$[A-Za-z_]\w*/)) return "variableName.function";
      if (stream.peek() === '"') return consumeQuotedString(stream, '"');
      // Verilog sized/based numeric literals (8'hFF, 16'b1010_0101, 32'sd100, '0, '1, 'x, 'z)
      if (stream.match(/^(?:\d*\s*'[sS]?[bBoOdDhH][\da-fA-FxXzZ?_]+|'[01xXzZ]|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?(?:fs|ps|ns|us|ms|s)?)\b/)) {
        return "number";
      }
      const wordMatch = stream.match(/^[A-Za-z_]\w*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        if (VERILOG_TYPES.has(raw)) return "typeName.standard";
        if (VERILOG_KEYWORDS.has(raw)) return "keyword";
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(raw)) return "macroName";
        if (stream.match(/^\s*(?=\()/, false)) return "variableName.function";
        return "variableName";
      }
      if (stream.match(/^(?:<=|>=|===|!==|==|!=|&&|\|\||<<<|>>>|<<|>>|[=<>!+\-*/%&|^~?:;,()[\]{}#.@]+)/)) {
        return "operator";
      }
      stream.next();
      return null;
    },
  });

  const blockFold = createKeywordPairFoldService([
    { open: /\bmodule\b/, close: /\bendmodule\b/ },
    { open: /\bbegin\b/, close: /\bend\b/ },
    { open: /\bcase[xz]?\b/, close: /\bendcase\b/ },
    { open: /\bfunction\b/, close: /\bendfunction\b/ },
    { open: /\btask\b/, close: /\bendtask\b/ },
    { open: /\bgenerate\b/, close: /\bendgenerate\b/ },
    { open: /\binterface\b/, close: /\bendinterface\b/ },
  ]);
  return [lang, blockFold, braceFoldService, indentFoldService];
}

/* ==================== 8. TOML & INI / CFG / ENV ==================== */

function createTomlExtension(): Extension[] {
  const lang = StreamLanguage.define<{ multiQuote: '"""' | "'''" | null }>({
    startState: () => ({ multiQuote: null }),
    token(stream, state) {
      if (state.multiQuote) {
        while (!stream.eol()) {
          if (stream.match(state.multiQuote)) {
            state.multiQuote = null;
            break;
          }
          if (state.multiQuote === '"""' && stream.peek() === "\\") stream.next();
          stream.next();
        }
        return "string";
      }
      const sol = stream.sol();
      if (stream.eatSpace()) return null;

      if (stream.match("#")) {
        stream.skipToEnd();
        return "comment";
      }
      // Table headers [package] / [[bin]]
      if (sol && stream.match(/^\[\[?[^\]]+\]\]?/)) {
        return "labelName";
      }
      if (stream.match('"""')) {
        state.multiQuote = '"""';
        return "string";
      }
      if (stream.match("'''")) {
        state.multiQuote = "'''";
        return "string";
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      // Key before =
      if (stream.match(/^[A-Za-z0-9_.-]+(?=\s*=)/)) {
        return "propertyName";
      }
      // ISO date-time or hex/oct/bin/float/int
      if (stream.match(/^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?|0x[\da-f_]+|0o[0-7_]+|0b[01_]+|[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\b/i)) {
        return "number";
      }
      if (stream.match(/^(?:true|false|inf|nan)\b/)) return "bool";
      if (stream.match(/^[=[\]{},.]+/)) return "operator";
      stream.next();
      return null;
    },
  });

  return [lang, sectionFoldService, indentFoldService];
}

function createIniExtension(): Extension[] {
  const lang = StreamLanguage.define({
    token(stream) {
      const sol = stream.sol();
      if (stream.eatSpace()) return null;

      if (stream.match(/^[;#]/)) {
        stream.skipToEnd();
        return "comment";
      }
      if (sol && stream.match(/^\[[^\]]+\]/)) {
        return "labelName";
      }
      if (sol && stream.match(/^[A-Za-z0-9_.-]+(?=\s*[:=])/)) {
        return "propertyName";
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      if (stream.match(/^(?:0x[\da-f]+|0b[01]+|-?\d+(?:\.\d+)?)\b/i)) return "number";
      if (stream.match(/^(?:true|false|yes|no|on|off)\b/i)) return "bool";
      if (stream.match(/^[:=]/)) return "operator";
      if (!stream.match(/^[^\s;#"'=:]+/)) stream.next();
      return null;
    },
  });

  return [lang, sectionFoldService, indentFoldService];
}

/* ==================== 9. Diff / Patch ==================== */

function createDiffExtension(): Extension[] {
  const lang = StreamLanguage.define({
    token(stream) {
      if (stream.sol()) {
        if (stream.match(/^(?:diff --git|index |new file|deleted file|similarity|rename |Binary files|--- |\+\+\+ )/)) {
          stream.skipToEnd();
          return "meta";
        }
        if (stream.match(/^@@[^@]*@@/)) {
          stream.skipToEnd();
          return "labelName";
        }
        if (stream.peek() === "+") {
          stream.skipToEnd();
          return "inserted";
        }
        if (stream.peek() === "-") {
          stream.skipToEnd();
          return "deleted";
        }
      }
      stream.skipToEnd();
      return null;
    },
  });

  return [lang];
}

/* ==================== 10. Bash / Shell Web Fallback ==================== */

const SHELL_KEYWORDS = new Set([
  "if", "then", "elif", "else", "fi", "for", "in", "do", "done", "while", "until",
  "case", "esac", "select", "function", "local", "export", "readonly", "declare",
  "typeset", "return", "exit", "break", "continue", "shift", "trap", "set", "unset",
  "source", "eval", "exec", "true", "false",
]);

function createBashFallbackExtension(): Extension[] {
  const lang = StreamLanguage.define({
    token(stream) {
      if (stream.eatSpace()) return null;
      if (stream.match("#")) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.peek() === '"' || stream.peek() === "'") {
        return consumeQuotedString(stream, stream.peek() as '"' | "'");
      }
      if (stream.match(/^\$(?:\([^)]+\)|\{[^}]+\}|[@*#?$!-]|\w+)/)) {
        return "variableName.special";
      }
      if (stream.match(/^--?[A-Za-z0-9][\w-]*/)) return "atom";
      if (stream.match(/^(?:0x[\da-f]+|\d+(?:\.\d+)?)\b/i)) return "number";
      const wordMatch = stream.match(/^[A-Za-z_][\w-]*/);
      if (wordMatch) {
        const raw = typeof wordMatch === "boolean" ? stream.current() : wordMatch[0];
        if (stream.peek() === "=") return "propertyName";
        if (SHELL_KEYWORDS.has(raw)) return "keyword";
        return "variableName";
      }
      if (stream.match(/^(?:&&|\|\||>>|<<|2>&1|[|&;<>()=])/)) return "operator";
      stream.next();
      return null;
    },
  });

  return [lang, indentFoldService];
}

/* ==================== Public Lazy Dispatcher ==================== */

const embeddedLangCache = new Map<string, Language | null>();

/** Returns only the CodeMirror `Language` parser (cached) for nested highlighting inside Markdown fences. */
export function getEmbeddedCmLanguage(lang: string): Language | null {
  const key = lang.trim().toLowerCase();
  if (embeddedLangCache.has(key)) return embeddedLangCache.get(key) ?? null;
  const exts = buildEmbeddedLanguage(key);
  const found = (exts.find((e) => e instanceof Language) as Language | undefined) ?? null;
  embeddedLangCache.set(key, found);
  return found;
}

export function buildEmbeddedLanguage(lang: string): Extension[] {
  switch (lang.trim().toLowerCase()) {
    case "asm":
    case "s":
    case "a51":
    case "armasm":
    case "gas":
      return createAsmExtension();
    case "ld":
    case "lds":
    case "linker":
    case "icf":
    case "sct":
      return createLinkerExtension();
    case "cmake":
      return createCmakeExtension();
    case "make":
    case "makefile":
    case "mk":
      return createMakefileExtension();
    case "dts":
    case "dtsi":
    case "devicetree":
      return createDtsExtension();
    case "kconfig":
    case "defconfig":
      return createKconfigExtension();
    case "v":
    case "sv":
    case "vh":
    case "svh":
    case "verilog":
    case "systemverilog":
      return createVerilogExtension();
    case "toml":
      return createTomlExtension();
    case "ini":
    case "cfg":
    case "conf":
    case "env":
    case "properties":
      return createIniExtension();
    case "diff":
    case "patch":
      return createDiffExtension();
    case "bash":
    case "shell":
    case "sh":
    case "zsh":
      return createBashFallbackExtension();
    default:
      return [];
  }
}
