import type { Node as PMNode } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import {
  getBlockSource,
  getNodeLineRange,
  type SourceLineRange,
} from "./markdownRoundtrip";
import { emdeSchema } from "./schema";

const WORD_CHAR_RE = /[A-Za-z0-9_$]/;

/**
 * Finds exact whole-word occurrences of `symbol` inside `text`, respecting C/C++
 * identifier boundaries and GAS local `.L*` labels while tolerating adjacent CJK prose.
 */
export function findWholeWordRanges(
  text: string,
  symbol: string
): Array<{ start: number; end: number }> {
  const sym = symbol.trim();
  if (!sym || text.length < sym.length) return [];
  const isDotLocal = sym.startsWith(".");
  const ranges: Array<{ start: number; end: number }> = [];
  let from = 0;
  while (from <= text.length - sym.length) {
    const idx = text.indexOf(sym, from);
    if (idx < 0) break;
    const prev = idx > 0 ? text[idx - 1] : "";
    const next = idx + sym.length < text.length ? text[idx + sym.length] : "";
    const leftOk =
      !prev || (!WORD_CHAR_RE.test(prev) && (!isDotLocal || (prev !== "." && prev !== "%")));
    const rightOk = !next || (!WORD_CHAR_RE.test(next) && (!isDotLocal || next !== "."));
    if (leftOk && rightOk) {
      ranges.push({ start: idx, end: idx + sym.length });
      from = idx + sym.length;
    } else {
      from = idx + 1;
    }
  }
  return ranges;
}

export type ResolvedLineTarget =
  | {
      kind: "code_block";
      pos: number;
      node: PMNode;
      /** 1-based line number inside this code block's CodeMirror document. */
      innerLine: number;
    }
  | {
      kind: "node";
      pos: number;
      node: PMNode;
    };

function countTextLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

interface ChildLineEntry {
  child: PMNode;
  pos: number;
  range: SourceLineRange;
}

function collectChildEntries(
  container: PMNode,
  firstChildPos: number,
  isDocRoot: boolean,
  parentRange?: SourceLineRange
): ChildLineEntry[] | null {
  const entries: ChildLineEntry[] = [];
  let pos = firstChildPos;
  let fallbackLine = parentRange?.startLine ?? 1;

  for (let i = 0; i < container.childCount; i++) {
    const child = container.child(i);
    let range = getNodeLineRange(child);
    if (!range) {
      if (isDocRoot) {
        const raw = getBlockSource(child);
        const lines = countTextLines(raw);
        range = {
          startLine: fallbackLine,
          endLine: fallbackLine + lines - 1,
          ...(child.type === emdeSchema.nodes.code_block
            ? { contentStartLine: fallbackLine + 1 }
            : {}),
        };
        const nextChild = i + 1 < container.childCount ? container.child(i + 1) : null;
        const tight =
          child.type === emdeSchema.nodes.html_comment &&
          nextChild?.type === emdeSchema.nodes.code_block;
        fallbackLine = range.endLine + (tight ? 1 : 2);
      } else if (container.type === emdeSchema.nodes.table && parentRange) {
        const rowLine = i === 0 ? parentRange.startLine : parentRange.startLine + 1 + i;
        range = { startLine: rowLine, endLine: rowLine };
      } else {
        return null;
      }
    } else if (isDocRoot) {
      const nextChild = i + 1 < container.childCount ? container.child(i + 1) : null;
      const tight =
        child.type === emdeSchema.nodes.html_comment &&
        nextChild?.type === emdeSchema.nodes.code_block;
      fallbackLine = range.endLine + (tight ? 1 : 2);
    }

    entries.push({ child, pos, range });
    pos += child.nodeSize;
  }

  return entries.length > 0 ? entries : null;
}

function pickEntryForLine(
  entries: ChildLineEntry[],
  lineNo: number,
  isTable: boolean
): ChildLineEntry {
  // 1. Exact containment match
  for (const entry of entries) {
    if (lineNo >= entry.range.startLine && lineNo <= entry.range.endLine) {
      return entry;
    }
  }
  // 2. Before first child
  if (lineNo < entries[0].range.startLine) {
    return entries[0];
  }
  // 3. Between siblings (blank line gap or GFM table `|---|---|` separator line)
  for (let i = 1; i < entries.length; i++) {
    if (lineNo < entries[i].range.startLine) {
      if (isTable && i === 1 && lineNo === entries[0].range.endLine + 1) {
        return entries[0];
      }
      return entries[i];
    }
  }
  // 4. Past last child
  return entries[entries.length - 1];
}

function resolveInsideContainer(
  container: PMNode,
  firstChildPos: number,
  lineNo: number,
  isDocRoot: boolean,
  parentRange?: SourceLineRange
): ResolvedLineTarget | null {
  const entries = collectChildEntries(container, firstChildPos, isDocRoot, parentRange);
  if (!entries) return null;

  const picked = pickEntryForLine(entries, lineNo, container.type === emdeSchema.nodes.table);
  const { child, pos, range } = picked;

  if (child.type === emdeSchema.nodes.code_block) {
    const contentStart = range.contentStartLine ?? range.startLine + 1;
    const innerLine = Math.max(1, lineNo - contentStart + 1);
    return { kind: "code_block", pos, node: child, innerLine };
  }

  if (child.type === emdeSchema.nodes.table) {
    const rowEntries = collectChildEntries(child, pos + 1, false, range);
    if (rowEntries) {
      const pickedRow = pickEntryForLine(rowEntries, lineNo, true);
      return { kind: "node", pos: pickedRow.pos, node: pickedRow.child };
    }
    return { kind: "node", pos, node: child };
  }

  if (
    child.type === emdeSchema.nodes.bullet_list ||
    child.type === emdeSchema.nodes.ordered_list
  ) {
    const itemEntries = collectChildEntries(child, pos + 1, false, range);
    if (itemEntries) {
      const pickedItem = pickEntryForLine(itemEntries, lineNo, false);
      const deeper = resolveInsideContainer(
        pickedItem.child,
        pickedItem.pos + 1,
        lineNo,
        false,
        pickedItem.range
      );
      if (deeper) return deeper;
      return { kind: "node", pos: pickedItem.pos, node: pickedItem.child };
    }
    return { kind: "node", pos, node: child };
  }

  if (child.type === emdeSchema.nodes.blockquote) {
    const firstChild = child.firstChild;
    const firstRange = firstChild ? getNodeLineRange(firstChild) : undefined;
    if (
      child.attrs.callout &&
      lineNo === range.startLine &&
      firstRange &&
      firstRange.startLine > lineNo
    ) {
      return { kind: "node", pos, node: child };
    }
    const deeper = resolveInsideContainer(child, pos + 1, lineNo, false, range);
    if (deeper) return deeper;
    return { kind: "node", pos, node: child };
  }

  return { kind: "node", pos, node: child };
}

/**
 * Resolves a 1-based Markdown source line number to the most specific ProseMirror AST target:
 * top-level blocks, exact GFM `table_row`, exact nested `list_item` paragraph, nested
 * `blockquote` inner blocks, or top-level/nested `code_block` with exact 1-based `innerLine`.
 */
export function resolveDocPosForLine(doc: PMNode, lineNo: number): ResolvedLineTarget | null {
  if (doc.childCount === 0) return null;
  const safeLine = Math.max(1, Math.floor(lineNo));
  return resolveInsideContainer(doc, 0, safeLine, true);
}

export interface PmFocusHighlightSpec {
  from: number;
  to: number;
  symbol?: string;
  flash: boolean;
  flashSeq: number;
}

interface PmFocusPluginState {
  spec: PmFocusHighlightSpec | null;
  decos: DecorationSet;
}

export const pmFocusHighlightKey = new PluginKey<PmFocusPluginState>("emde-pm-focus-highlight");

function buildFocusDecorations(doc: PMNode, spec: PmFocusHighlightSpec | null): DecorationSet {
  if (!spec || spec.from < 0 || spec.to > doc.content.size || spec.from >= spec.to) {
    return DecorationSet.empty;
  }
  const node = doc.nodeAt(spec.from);
  if (!node || spec.from + node.nodeSize !== spec.to) {
    return DecorationSet.empty;
  }

  const flashCls = spec.flash
    ? spec.flashSeq % 2 === 0
      ? " is-focus-flash"
      : " is-focus-flash-alt"
    : "";
  const decos: Decoration[] = [
    Decoration.node(spec.from, spec.to, {
      class: `emde-ctx-focus-block${flashCls}`,
      "data-focus-target": "true",
      "data-focus-seq": String(spec.flashSeq),
    }),
  ];

  const symbol = spec.symbol?.trim();
  if (symbol) {
    const codeMatches: Array<{ from: number; to: number }> = [];
    const plainMatches: Array<{ from: number; to: number }> = [];
    node.descendants((child, relPos) => {
      if (!child.isText || !child.text) return true;
      const inCode = child.marks.some((m) => m.type === emdeSchema.marks.code);
      const basePos = spec.from + 1 + relPos;
      for (const m of findWholeWordRanges(child.text, symbol)) {
        const range = { from: basePos + m.start, to: basePos + m.end };
        if (inCode) codeMatches.push(range);
        else plainMatches.push(range);
      }
      return true;
    });
    const chosen = codeMatches.length > 0 ? codeMatches : plainMatches;
    for (const m of chosen) {
      decos.push(
        Decoration.inline(m.from, m.to, {
          class: "emde-ctx-focus-symbol",
          "data-focus-symbol": "true",
        })
      );
    }
  }

  return DecorationSet.create(doc, decos);
}

export function createFocusHighlightPlugin(): Plugin<PmFocusPluginState> {
  return new Plugin<PmFocusPluginState>({
    key: pmFocusHighlightKey,
    state: {
      init: () => ({ spec: null, decos: DecorationSet.empty }),
      apply(tr, prev, _old, newState) {
        const meta = tr.getMeta(pmFocusHighlightKey) as PmFocusHighlightSpec | null | undefined;
        if (meta !== undefined) {
          return {
            spec: meta,
            decos: buildFocusDecorations(newState.doc, meta),
          };
        }
        if (tr.docChanged && prev.spec) {
          return { spec: null, decos: DecorationSet.empty };
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        return pmFocusHighlightKey.getState(state)?.decos ?? null;
      },
    },
  });
}
