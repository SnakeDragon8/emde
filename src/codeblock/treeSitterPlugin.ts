import { Compartment, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin } from "@codemirror/view";
import {
  HighlightStyle,
  StreamLanguage,
  foldGutter,
  foldService,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { cpp } from "@codemirror/lang-cpp";
import type { FoldRange, HighlightSpan } from "@/types/emde";
import { bridge, isTauriRuntime } from "@/services/bridge";
import { collectCodeScopes, tokenizeCodeLine } from "@/utils/syntaxHighlight";
import { createBracketGuidesExtension } from "./bracketGuidesPlugin";

const setTsSpansEffect = StateEffect.define<HighlightSpan[]>();
const setTsFoldsEffect = StateEffect.define<FoldRange[]>();

/**
 * Custom EMDE HighlightStyle bound to our CSS theme tokens (`--ts-*`),
 * replacing CodeMirror's dated default blue/green/red palette across Light, Dark, and Sepia themes.
 */
export const emdeCodeTheme = EditorView.theme({
  "&": {
    fontFamily: "var(--emde-font-mono)",
    fontSize: "var(--emde-code-font-size)",
  },
  ".cm-scroller": {
    fontFamily: "var(--emde-font-mono)",
    lineHeight: "var(--emde-code-line-height)",
  },
  ".cm-content, .cm-line, .cm-gutters": {
    fontFamily: "var(--emde-font-mono)",
  },
});

export const emdeHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.modifier, t.definitionKeyword], color: "var(--ts-keyword)", fontWeight: "var(--emde-code-kw-weight, 500)" },
  { tag: [t.standard(t.typeName)], color: "var(--ts-builtin-type)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--ts-type)" },
  { tag: [t.string, t.special(t.string), t.character], color: "var(--ts-string)" },
  { tag: [t.number, t.integer, t.float, t.bool, t.null], color: "var(--ts-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--ts-comment)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: "var(--ts-function)" },
  { tag: [t.processingInstruction, t.meta, t.macroName], color: "var(--ts-preproc)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--ts-property)" },
  { tag: [t.variableName, t.local(t.variableName), t.definition(t.variableName)], color: "var(--ts-variable)" },
  { tag: [t.operator, t.punctuation, t.paren, t.brace, t.squareBracket, t.separator], color: "var(--ts-operator)" },
  { tag: [t.heading], color: "var(--emde-fg)", fontWeight: "500" },
  { tag: [t.strong], fontWeight: "500" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.link, t.url], color: "var(--emde-accent)" },
]);

export function buildByteToUtf16Table(text: string): Uint32Array | null {
  if (!/[^\x00-\x7f]/.test(text)) return null;
  const table = new Uint32Array(new TextEncoder().encode(text).length + 1);
  let byte = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const bytes = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    table.fill(i, byte, byte + bytes);
    byte += bytes;
    i += cp > 65535 ? 2 : 1;
  }
  table[byte] = text.length;
  return table;
}

function buildTsDecorations(text: string, spans: HighlightSpan[]): DecorationSet {
  if (!spans.length) return Decoration.none;
  const byteToChar = buildByteToUtf16Table(text);
  const offset = (byte: number) => byteToChar ? byteToChar[Math.min(byte, byteToChar.length - 1)] : Math.min(byte, text.length);
  const decos: ReturnType<Decoration["range"]>[] = [];
  let lastTo = 0;

  for (const s of spans) {
    const from = offset(s.startByte) ?? 0;
    const to = offset(s.endByte) ?? from;
    if (to > from && from >= lastTo && to <= text.length) {
      decos.push(Decoration.mark({ class: `emde-ts-${s.kind}` }).range(from, to));
      lastTo = to;
    }
  }
  return Decoration.set(decos);
}

function deferredLanguage(load: () => Promise<Extension>): Extension[] {
  const slot = new Compartment();
  return [slot.of([]), ViewPlugin.define(view => {
    let disposed = false;
    void load().then(language => {
      if (!disposed) view.dispatch({ effects: slot.reconfigure(language) });
    }).catch(() => { /* Keep editing available if a language chunk cannot load. */ });
    return { destroy() { disposed = true; } };
  })];
}

// Lightweight token and indentation fallback for files without a bundled
// grammar. Native Tree-sitter decorations still take precedence when available.
function buildFileFallback(lang: string): Extension[] {
  const comment = lang === "asm" ? /^(?:;|@|\/\/)/ : lang === "ini" ? /^[;#]/ : /^#/;
  const syntax = StreamLanguage.define({
    token(stream) {
      if (stream.eatSpace()) return null;
      if (stream.match(comment)) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.match(/^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/)) return "string";
      if (stream.match(/^(?:0x[\da-f]+|0b[01]+|\d+(?:\.\d+)?)(?:[kmg])?\b/i)) return "number";
      if (stream.match(/^\$(?:\([^)]+\)|\{[^}]+\}|\w+)/)) return "variableName";
      if (stream.match(/^[\w.-]+(?=\s*[:=])/)) return "propertyName";
      if (stream.match(/^[\w.-]+(?=\s*\()/)) return "function";
      if (stream.match(/^(?:if|else|fi|for|in|do|done|then|case|export|while|true|false|include|memory|sections|ldr|str|mov|add|sub|bx|bl)\b/i)) return "keyword";
      if (!stream.match(/^[\w.-]+/)) stream.next();
      return null;
    },
  });
  const indented = foldService.of(({ doc }, start, end) => {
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
  return [syntax, indented];
}

export function getFallbackCmLanguage(lang: string): Extension[] {
  switch (lang.trim().toLowerCase()) {
    case "c":
    case "h":
    case "cpp":
    case "c++":
    case "cc":
    case "cxx":
    case "hh":
    case "hxx":
    case "hpp":
      return [cpp()];
    case "rs":
    case "rust":
      return deferredLanguage(async () => (await import("@codemirror/lang-rust")).rust());
    case "py":
    case "python":
      return deferredLanguage(async () => (await import("@codemirror/lang-python")).python());
    case "json":
    case "jsonc":
      return deferredLanguage(async () => (await import("@codemirror/lang-json")).json());
    case "bash":
    case "shell":
    case "sh":
    case "make":
    case "yaml":
    case "toml":
    case "ini":
    case "asm":
    case "cmake":
    case "ld":
      return buildFileFallback(lang);
    case "html":
    case "svg":
    case "xml":
      return deferredLanguage(async () => (await import("@codemirror/lang-html")).html());
    case "md":
    case "markdown":
      return deferredLanguage(async () => (await import("@codemirror/lang-markdown")).markdown());
    default:
      return [];
  }
}

export function isCLikeLang(lang: string): boolean {
  return /^(c|h|cpp|c\+\+|cc|cxx|hpp|hh|hxx)$/.test(lang.trim().toLowerCase());
}

/** Deterministic Web-mode fallback producing the exact same `.emde-ts-*` spans as Rust Tree-sitter. */
function highlightCLikeFallback(language: string, code: string): HighlightSpan[] {
  const scope = collectCodeScopes(code);
  const encoder = new TextEncoder();
  const spans: HighlightSpan[] = [];
  let byteOffset = 0;
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const tokens = tokenizeCodeLine(line, language, scope);
    let lineByte = byteOffset;
    for (const tok of tokens) {
      const len = encoder.encode(tok.text).length;
      if (tok.kind !== "plain" && len > 0) {
        const mappedKind =
          tok.kind === "macro" ? "preproc" : tok.kind === "ident" ? "variable" : tok.kind;
        spans.push({
          startByte: lineByte,
          endByte: lineByte + len,
          kind: mappedKind,
        });
      }
      lineByte += len;
    }
    byteOffset = lineByte + 1;
  }
  return spans;
}

export function createTreeSitterExtension(language: string): Extension[] {
  const tsField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      let next = value.map(tr.changes);
      for (const eff of tr.effects) {
        if (eff.is(setTsSpansEffect)) {
          next = buildTsDecorations(tr.state.doc.toString(), eff.value);
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const foldsField = StateField.define<FoldRange[]>({
    create: () => [],
    update(value, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setTsFoldsEffect)) {
          return eff.value;
        }
      }
      return value;
    },
  });

  const tsFoldProvider = foldService.of((state, lineStart) => {
    const folds = state.field(foldsField, false) || [];
    const line = state.doc.lineAt(lineStart);
    const lineIdx = line.number - 1;
    const match = folds.find((f) => f.startLine === lineIdx && f.endLine > f.startLine);
    if (!match || match.endLine + 1 > state.doc.lines) return null;
    const endLine = state.doc.line(match.endLine + 1);
    return { from: line.to, to: endLine.to };
  });

  const fallbackLang = getFallbackCmLanguage(language);
  const normLang = language.trim().toLowerCase();
  const enableBracketGuides = !["text", "txt", "plain", "md", "markdown"].includes(normLang);

  const extensions: Extension[] = [
    emdeCodeTheme,
    syntaxHighlighting(emdeHighlightStyle, { fallback: true }),
    foldGutter({
      openText: "▾",
      closedText: "▸",
      foldingChanged: update => update.transactions.some(tr => tr.effects.some(effect => effect.is(setTsFoldsEffect))),
    }),
    tsField,
    foldsField,
    tsFoldProvider,
    ...(enableBracketGuides ? [createBracketGuidesExtension()] : []),
    ...fallbackLang,
  ];

  return extensions;
}

export async function syncTreeSitter(
  view: EditorView,
  language: string,
  current: () => boolean,
  anchor?: { anchorSrc?: string; anchorStartLine?: number | null }
): Promise<void> {
  const code = view.state.doc.toString();
  if (!code.trim()) {
    view.dispatch({ effects: [setTsSpansEffect.of([]), setTsFoldsEffect.of([])] });
    return;
  }
  if (!isTauriRuntime()) {
    if (!isCLikeLang(language)) return;
    const spans = highlightCLikeFallback(language, code);
    view.dispatch({ effects: [setTsSpansEffect.of(spans)] });
    return;
  }
  try {
    const [spans, folds] = await Promise.all([
      bridge.highlightCode(language, code, current, anchor),
      bridge.getCodeFolds(language, code, current),
    ]);
    if (!current() || view.state.doc.toString() !== code) return;
    view.dispatch({
      effects: [setTsSpansEffect.of(spans), setTsFoldsEffect.of(folds)],
    });
  } catch {
    // Keep CodeMirror harmonized fallback on error
  }
}
