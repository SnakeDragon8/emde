import { Compartment, type EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  HighlightStyle,
  Language,
  LanguageDescription,
  LanguageSupport,
  foldGutter,
  foldService,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { FoldRange, HighlightSpan, SyntaxNavRole } from "@/types/emde";
import { bridge } from "@/services/bridge";
import { isAsmLang, isLinkerLang } from "@/utils/asmLdShared";
import { buildByteToUtf16Table } from "@/utils/utf8";
import { isCLikeLang } from "./peerCode";
import { createBracketGuidesExtension } from "./bracketGuidesPlugin";

export { buildByteToUtf16Table };

export interface ResolvedSyntaxToken {
  from: number;
  to: number;
  kind: string;
  role?: SyntaxNavRole;
}

interface TsFieldState {
  tokens: ResolvedSyntaxToken[];
}

export const setTsSpansEffect = StateEffect.define<HighlightSpan[]>();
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
  ".cm-cursor, .cm-dropCursor": {
    borderLeft: "none",
    width: "2.2px",
    borderRadius: "2px",
    background: "var(--emde-caret-color)",
    boxShadow: "0 0 8px rgba(var(--emde-caret-rgb), 0.36)",
    transition:
      "left 68ms cubic-bezier(0.22, 1, 0.36, 1), top 68ms cubic-bezier(0.22, 1, 0.36, 1), height 75ms ease, width 90ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease",
  },
  ".cm-cursorLayer": {
    animation: "none",
  },
  "&.cm-focused .cm-cursor": {
    animation: "emdeCaretBreathe 1.15s ease-in-out infinite",
  },
  "&.cm-focused.emde-cm-caret-moving .cm-cursor": {
    animation: "none",
    opacity: "1",
  },
  ":root[data-caret-mode='overtype'] & .cm-cursor": {
    width: "0.62em",
    borderRadius: "3px",
    background: "rgba(var(--emde-caret-rgb), 0.24)",
    border: "1.5px solid var(--emde-caret-color)",
    boxShadow: "0 0 10px rgba(var(--emde-caret-rgb), 0.28)",
  },
  "::selection": {
    background: "transparent",
    color: "inherit",
  },
  "&.cm-editor > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-editor:not(.cm-focused) > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
    background: "transparent",
  },
  "&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    background: "var(--emde-selection-bg)",
    borderRadius: "2px",
  },
  ".cm-activeLine, &.cm-has-selection .cm-activeLine": {
    backgroundColor: "transparent",
  },
  "&.cm-focused:not(.cm-has-selection) .cm-activeLine": {
    backgroundColor: "rgba(127, 135, 152, 0.085)",
  },
  ".cm-activeLineGutter": {
    background: "transparent",
    color: "var(--emde-fg-muted)",
    fontWeight: "400",
  },
  "&.cm-focused .cm-activeLineGutter": {
    background: "transparent",
    color: "var(--emde-fg)",
    fontWeight: "500",
  },
});

export const emdeHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.modifier, t.definitionKeyword, t.tagName], color: "var(--ts-keyword)", fontWeight: "var(--emde-code-kw-weight, 500)" },
  { tag: [t.standard(t.typeName), t.atom], color: "var(--ts-builtin-type)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--ts-type)" },
  { tag: [t.string, t.special(t.string), t.character, t.regexp], color: "var(--ts-string)" },
  { tag: [t.number, t.integer, t.float, t.bool, t.null], color: "var(--ts-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--ts-comment)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName)), t.labelName], color: "var(--ts-function)" },
  { tag: [t.processingInstruction, t.meta, t.macroName], color: "var(--ts-preproc)" },
  { tag: [t.propertyName, t.attributeName], color: "var(--ts-property)" },
  { tag: [t.special(t.variableName)], color: "var(--ts-parameter)" },
  { tag: [t.variableName, t.local(t.variableName), t.definition(t.variableName)], color: "var(--ts-variable)" },
  { tag: [t.operator, t.punctuation, t.paren, t.brace, t.squareBracket, t.separator], color: "var(--ts-operator)" },
  { tag: [t.inserted], color: "var(--emde-ok)" },
  { tag: [t.deleted], color: "var(--emde-danger)" },
  { tag: [t.heading], color: "var(--emde-fg)", fontWeight: "500" },
  { tag: [t.strong], fontWeight: "500" },
  { tag: [t.emphasis], fontStyle: "italic" },
  { tag: [t.link, t.url], color: "var(--emde-accent)" },
]);

const tsMarkCache = new Map<string, Decoration>();
function getTsMark(kind: string): Decoration {
  let mark = tsMarkCache.get(kind);
  if (!mark) {
    mark = Decoration.mark({ class: `emde-ts-${kind}` });
    tsMarkCache.set(kind, mark);
  }
  return mark;
}

function buildTsTokens(text: string, spans: HighlightSpan[]): ResolvedSyntaxToken[] {
  if (!spans.length) return [];
  const byteToChar = buildByteToUtf16Table(text);
  const offset = (byte: number) =>
    byteToChar
      ? byteToChar[Math.min(byte, byteToChar.length - 1)]
      : Math.min(byte, text.length);
  const tokens: ResolvedSyntaxToken[] = [];
  let lastTo = 0;

  for (const s of spans) {
    const from = offset(s.startByte) ?? 0;
    const to = offset(s.endByte) ?? from;
    if (to > from && from >= lastTo && to <= text.length) {
      tokens.push(s.role ? { from, to, kind: s.kind, role: s.role } : { from, to, kind: s.kind });
      lastTo = to;
    }
  }
  return tokens;
}

/**
 * Shared singleton StateField holding the sorted UTF-16 `ResolvedSyntaxToken[]` table
 * (single source of truth for AST navigation roles across ProseMirror code blocks, SourceEditor,
 * Markdown source mode, and Context Window). Decorations are built strictly over `view.visibleRanges`
 * by `tsVisibleDecoPlugin` so 10k-line files never materialize tens of thousands of offscreen marks.
 */
export const tsStateField = StateField.define<TsFieldState>({
  create: () => ({ tokens: [] }),
  update(value, tr) {
    let next = value;
    if (tr.docChanged && value.tokens.length > 0) {
      // Find earliest edited position so tokens strictly before the change copy in O(1) without mapPos
      let minChangedFrom = tr.startState.doc.length;
      tr.changes.iterChangedRanges((fromA) => {
        if (fromA < minChangedFrom) minChangedFrom = fromA;
      });
      // Binary search first token whose `to > minChangedFrom`
      const toks = value.tokens;
      let lo = 0;
      let hi = toks.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (toks[mid].to <= minChangedFrom) lo = mid + 1;
        else hi = mid;
      }
      const mappedTokens: ResolvedSyntaxToken[] = lo > 0 ? toks.slice(0, lo) : [];
      for (let i = lo; i < toks.length; i++) {
        const tok = toks[i];
        const from = tr.changes.mapPos(tok.from, 1);
        const to = tr.changes.mapPos(tok.to, -1);
        if (to > from) {
          mappedTokens.push(
            tok.role ? { from, to, kind: tok.kind, role: tok.role } : { from, to, kind: tok.kind }
          );
        }
      }
      next = { tokens: mappedTokens };
    }
    for (const eff of tr.effects) {
      if (eff.is(setTsSpansEffect)) {
        next = { tokens: buildTsTokens(tr.state.doc.toString(), eff.value) };
      }
    }
    return next;
  },
});

function buildVisibleTsDecorations(view: EditorView): DecorationSet {
  const field = view.state.field(tsStateField, false);
  const tokens = field?.tokens;
  if (!tokens || tokens.length === 0) return Decoration.none;
  const ranges = view.visibleRanges;
  if (!ranges.length) return Decoration.none;

  const builder = new RangeSetBuilder<Decoration>();
  let lastEnd = -1;
  for (let r = 0; r < ranges.length; r++) {
    const { from: visFrom, to: visTo } = ranges[r];
    if (visTo <= visFrom) continue;
    // Binary search first token with `tok.to > visFrom`
    let lo = 0;
    let hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tokens[mid].to <= visFrom) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.from >= visTo) break;
      const start = tok.from < visFrom ? visFrom : tok.from;
      const end = tok.to > visTo ? visTo : tok.to;
      if (end > start && start >= lastEnd) {
        builder.add(start, end, getTsMark(tok.kind));
        lastEnd = end;
      }
    }
  }
  return builder.finish();
}

const tsVisibleDecoPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildVisibleTsDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.transactions.some((tr) => tr.effects.some((e) => e.is(setTsSpansEffect)))
      ) {
        this.decorations = buildVisibleTsDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations }
);

/** O(log N) lookup of the authoritative AST/lexer token covering UTF-16 offset `pos`. */
export function getSyntaxTokenAt(state: EditorState, pos: number): ResolvedSyntaxToken | null {
  const field = state.field(tsStateField, false);
  const tokens = field?.tokens;
  if (!tokens || tokens.length === 0) return null;

  let lo = 0;
  let hi = tokens.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const tok = tokens[mid];
    if (pos < tok.from) {
      hi = mid - 1;
    } else if (pos >= tok.to) {
      lo = mid + 1;
    } else {
      return tok;
    }
  }
  // Right-edge cursor/hover compatibility: when pos lands on `tok.to` of the preceding token
  if (hi >= 0 && tokens[hi].to === pos && tokens[hi].role) {
    return tokens[hi];
  }
  return null;
}

/** True when Tree-sitter / inline-asm tokens have been populated for `[from, to]`. */
export function hasSyntaxSpansInRange(state: EditorState, from: number, to: number): boolean {
  const field = state.field(tsStateField, false);
  const tokens = field?.tokens;
  if (!tokens || tokens.length === 0) return false;
  let lo = 0;
  let hi = tokens.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const tok = tokens[mid];
    if (tok.to <= from) {
      lo = mid + 1;
    } else if (tok.from >= to) {
      hi = mid - 1;
    } else {
      return true;
    }
  }
  return false;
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

const mdFenceDescCache = new Map<string, LanguageDescription>();

function resolveMarkdownCodeLanguage(info: string): Language | LanguageDescription | null {
  const token = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!token) return null;
  switch (token) {
    case "c":
    case "h":
    case "cpp":
    case "c++":
    case "cc":
    case "cxx":
    case "hh":
    case "hxx":
    case "hpp":
      return getCachedMdDesc("cpp", async () => (await import("@codemirror/lang-cpp")).cpp());
    case "rs":
    case "rust":
      return getCachedMdDesc("rust", async () => (await import("@codemirror/lang-rust")).rust());
    case "py":
    case "python":
      return getCachedMdDesc("python", async () => (await import("@codemirror/lang-python")).python());
    case "json":
    case "jsonc":
      return getCachedMdDesc("json", async () => (await import("@codemirror/lang-json")).json());
    case "yaml":
    case "yml":
      return getCachedMdDesc("yaml", async () => (await import("@codemirror/lang-yaml")).yaml());
    case "js":
    case "javascript":
    case "mjs":
    case "cjs":
      return getCachedMdDesc("js", async () => (await import("@codemirror/lang-javascript")).javascript());
    case "jsx":
      return getCachedMdDesc("jsx", async () =>
        (await import("@codemirror/lang-javascript")).javascript({ jsx: true })
      );
    case "ts":
    case "typescript":
      return getCachedMdDesc("ts", async () =>
        (await import("@codemirror/lang-javascript")).javascript({ typescript: true })
      );
    case "tsx":
      return getCachedMdDesc("tsx", async () =>
        (await import("@codemirror/lang-javascript")).javascript({ jsx: true, typescript: true })
      );
    case "css":
      return getCachedMdDesc("css", async () => (await import("@codemirror/lang-css")).css());
    case "html":
    case "svg":
    case "xml":
      return getCachedMdDesc("html", async () => (await import("@codemirror/lang-html")).html());
    case "bash":
    case "shell":
    case "sh":
    case "zsh":
    case "make":
    case "makefile":
    case "mk":
    case "cmake":
    case "asm":
    case "s":
    case "a51":
    case "armasm":
    case "gas":
    case "ld":
    case "lds":
    case "linker":
    case "icf":
    case "sct":
    case "dts":
    case "dtsi":
    case "devicetree":
    case "kconfig":
    case "defconfig":
    case "v":
    case "sv":
    case "vh":
    case "svh":
    case "verilog":
    case "systemverilog":
    case "toml":
    case "ini":
    case "cfg":
    case "conf":
    case "env":
    case "properties":
    case "diff":
    case "patch":
      return getCachedMdDesc(`emb:${token}`, async () => {
        const lang = (await import("./embeddedLanguages")).getEmbeddedCmLanguage(token);
        return lang ? new LanguageSupport(lang) : (await import("@codemirror/lang-cpp")).cpp();
      });
    default:
      return null;
  }
}

function getCachedMdDesc(
  key: string,
  load: () => Promise<LanguageSupport>
): LanguageDescription {
  let desc = mdFenceDescCache.get(key);
  if (!desc) {
    desc = LanguageDescription.of({ name: key, load });
    mdFenceDescCache.set(key, desc);
  }
  return desc;
}

export function getFallbackCmLanguage(lang: string): Extension[] {
  const norm = lang.trim().toLowerCase();
  switch (norm) {
    case "c":
    case "h":
    case "cpp":
    case "c++":
    case "cc":
    case "cxx":
    case "hh":
    case "hxx":
    case "hpp":
      return deferredLanguage(async () => (await import("@codemirror/lang-cpp")).cpp());
    case "rs":
    case "rust":
      return deferredLanguage(async () => (await import("@codemirror/lang-rust")).rust());
    case "py":
    case "python":
      return deferredLanguage(async () => (await import("@codemirror/lang-python")).python());
    case "json":
    case "jsonc":
      return deferredLanguage(async () => (await import("@codemirror/lang-json")).json());
    case "yaml":
    case "yml":
      return deferredLanguage(async () => (await import("@codemirror/lang-yaml")).yaml());
    case "js":
    case "javascript":
    case "mjs":
    case "cjs":
      return deferredLanguage(async () => (await import("@codemirror/lang-javascript")).javascript());
    case "jsx":
      return deferredLanguage(async () =>
        (await import("@codemirror/lang-javascript")).javascript({ jsx: true })
      );
    case "ts":
    case "typescript":
      return deferredLanguage(async () =>
        (await import("@codemirror/lang-javascript")).javascript({ typescript: true })
      );
    case "tsx":
      return deferredLanguage(async () =>
        (await import("@codemirror/lang-javascript")).javascript({ jsx: true, typescript: true })
      );
    case "css":
      return deferredLanguage(async () => (await import("@codemirror/lang-css")).css());
    case "bash":
    case "shell":
    case "sh":
    case "zsh":
    case "make":
    case "makefile":
    case "mk":
    case "cmake":
    case "asm":
    case "s":
    case "a51":
    case "armasm":
    case "gas":
    case "ld":
    case "lds":
    case "linker":
    case "icf":
    case "sct":
    case "dts":
    case "dtsi":
    case "devicetree":
    case "kconfig":
    case "defconfig":
    case "v":
    case "sv":
    case "vh":
    case "svh":
    case "verilog":
    case "systemverilog":
    case "toml":
    case "ini":
    case "cfg":
    case "conf":
    case "env":
    case "properties":
    case "diff":
    case "patch":
      return deferredLanguage(async () =>
        (await import("./embeddedLanguages")).buildEmbeddedLanguage(norm)
      );
    case "html":
    case "svg":
    case "xml":
      return deferredLanguage(async () => (await import("@codemirror/lang-html")).html());
    case "md":
    case "markdown":
      return deferredLanguage(async () =>
        (await import("@codemirror/lang-markdown")).markdown({
          codeLanguages: resolveMarkdownCodeLanguage,
        })
      );
    default:
      return [];
  }
}

export { isAsmLang, isCLikeLang, isLinkerLang };

export function isSymbolNavigableLang(lang: string): boolean {
  return isCLikeLang(lang) || isAsmLang(lang) || isLinkerLang(lang);
}

export function isTreeSitterBackendLang(lang: string): boolean {
  return /^(c|h|cpp|c\+\+|cc|cxx|hpp|hh|hxx|rs|rust|py|python|json|jsonc|sh|bash|shell|zsh)$/.test(
    lang.trim().toLowerCase()
  );
}

/** Unified Markdown editor extension: CM6 Markdown shell + Tree-sitter fence decorations/tokens. */
export function createMarkdownTreeSitterExtension(): Extension[] {
  return [
    emdeCodeTheme,
    syntaxHighlighting(emdeHighlightStyle, { fallback: true }),
    tsStateField,
    tsVisibleDecoPlugin,
    ...getFallbackCmLanguage("markdown"),
  ];
}

/**
 * Single shared CodeMirror language extension builder across ALL surfaces
 * (ProseMirror CodeBlockNodeView, SourceEditor code & Markdown source mode, ContextWindowPane).
 */
export function buildCodeSurfaceLanguageExtension(lang: string, isVirtual = false): Extension[] {
  if (isVirtual) {
    return [
      emdeCodeTheme,
      syntaxHighlighting(emdeHighlightStyle, { fallback: true }),
      ...getFallbackCmLanguage("c"),
    ];
  }
  const norm = lang.trim().toLowerCase();
  if (norm === "md" || norm === "markdown") {
    return createMarkdownTreeSitterExtension();
  }
  return createTreeSitterExtension(lang);
}

export function createTreeSitterExtension(language: string): Extension[] {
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
  const enableBracketGuides = !["text", "txt", "plain", "md", "markdown", "diff", "patch"].includes(normLang);

  const extensions: Extension[] = [
    emdeCodeTheme,
    syntaxHighlighting(emdeHighlightStyle, { fallback: true }),
    foldGutter({
      openText: "▾",
      closedText: "▸",
      foldingChanged: update => update.transactions.some(tr => tr.effects.some(effect => effect.is(setTsFoldsEffect))),
    }),
    tsStateField,
    tsVisibleDecoPlugin,
    foldsField,
    tsFoldProvider,
    ...(enableBracketGuides ? [createBracketGuidesExtension(normLang)] : []),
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
  try {
    const { spans, folds } = await bridge.analyzeCodeSyntax(language, code, current, anchor);
    if (!current() || view.state.doc.toString() !== code) return;
    view.dispatch({
      effects: [setTsSpansEffect.of(spans), setTsFoldsEffect.of(folds)],
    });
  } catch {
    // Keep CodeMirror harmonized fallback on error
  }
}
