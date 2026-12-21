import { identifierAt } from "@/services/references";
import { Plugin, PluginKey, Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import {
  inputRules,
  textblockTypeInputRule,
  wrappingInputRule,
  InputRule,
} from "prosemirror-inputrules";
import type { Node as PMNode } from "prosemirror-model";
import type { OutlineItem } from "@/types/emde";
import { emdeSchema, normalizeCalloutKind } from "./schema";
import { isImeComposing } from "./imeGuard";

export interface SearchState {
  query: string;
  activeIndex: number;
  matches: Array<{ from: number; to: number }>;
  decos: DecorationSet;
}

export const pmSearchKey = new PluginKey<SearchState>("emde-pm-search");
export const inlineCtrlHoverKey = new PluginKey<{ from: number; to: number } | null>(
  "emde-inline-ctrl-hover"
);

export function inlineReference(view: EditorView, pos: number) {
  const at = view.state.doc.resolve(pos);
  const { node, offset } = at.parent.childAfter(at.parentOffset);
  const child = node?.marks.some((m) => m.type.name === "code")
    ? { node, offset }
    : at.parent.childBefore(at.parentOffset);
  if (!child.node?.marks.some((m) => m.type.name === "code")) return;
  const word = identifierAt(child.node.textContent, at.parentOffset - child.offset);
  return word ? { symbol: word.symbol } : undefined;
}

export function findDocMatches(doc: PMNode, query: string): Array<{ from: number; to: number }> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const matches: Array<{ from: number; to: number }> = [];
  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      const lower = node.text.toLowerCase();
      let start = 0;
      while (start < lower.length) {
        const idx = lower.indexOf(q, start);
        if (idx < 0) break;
        matches.push({ from: pos + idx, to: pos + idx + q.length });
        start = idx + q.length;
      }
    }
    return true;
  });
  return matches;
}

export function createSearchPlugin(): Plugin<SearchState> {
  return new Plugin<SearchState>({
    key: pmSearchKey,
    state: {
      init: () => ({ query: "", activeIndex: -1, matches: [], decos: DecorationSet.empty }),
      apply(tr, prev, _old, newState) {
        const meta = tr.getMeta(pmSearchKey) as { query: string; activeIndex: number } | undefined;
        if (!meta && !tr.docChanged) return prev;
        const query = meta ? meta.query : prev.query;
        if (!query.trim()) {
          if (!prev.query) return prev;
          return { query: "", activeIndex: -1, matches: [], decos: DecorationSet.empty };
        }
        const navigating = !tr.docChanged && query === prev.query;
        const matches = navigating ? prev.matches : findDocMatches(newState.doc, query);
        const rawIdx = meta ? meta.activeIndex : prev.activeIndex;
        const activeIndex =
          matches.length > 0 ? ((rawIdx % matches.length) + matches.length) % matches.length : -1;
        if (navigating && activeIndex === prev.activeIndex) return prev;
        const decos = DecorationSet.create(
          newState.doc,
          matches.map((m, idx) =>
            Decoration.inline(m.from, m.to, {
              class: idx === activeIndex ? "emde-find-match active" : "emde-find-match",
            })
          )
        );
        return { query, activeIndex, matches, decos };
      },
    },
    props: {
      decorations(state) {
        return pmSearchKey.getState(state)?.decos ?? null;
      },
    },
  });
}

export function extractOutline(doc: PMNode): OutlineItem[] {
  const items: OutlineItem[] = [];
  let idx = 0;
  doc.descendants((node, pos) => {
    if (node.type === emdeSchema.nodes.heading) {
      items.push({
        id: `h-${idx++}-${pos}`,
        level: Number(node.attrs.level) || 1,
        text: node.textContent.trim() || "—",
        pos,
      });
      return false;
    }
    return !node.isTextblock;
  });
  return items;
}

function markRule(regex: RegExp, markType: typeof emdeSchema.marks.strong): InputRule {
  return new InputRule(regex, (state, match, start, end) => {
    const inner = match[1];
    if (!inner) return null;
    const tr = state.tr.delete(start, end);
    tr.insertText(inner, start);
    tr.addMark(start, start + inner.length, markType.create());
    tr.removeStoredMark(markType);
    return tr;
  });
}

export function buildImeSafeInputRules(): Plugin {
  const headingRule = textblockTypeInputRule(
    /^(#{1,6})\s$/,
    emdeSchema.nodes.heading,
    (match) => ({ level: match[1].length })
  );
  const blockquoteRule = wrappingInputRule(/^\s*>\s$/, emdeSchema.nodes.blockquote);

  const taskItemRule = new InputRule(/^\s*[-+*]\s\[([ xX])\]\s$/, (state, match, start, end) => {
    const checked = match[1].toLowerCase() === "x";
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== emdeSchema.nodes.paragraph) return null;
    const item = emdeSchema.nodes.list_item.create({ checked }, [
      emdeSchema.nodes.paragraph.create(),
    ]);
    const list = emdeSchema.nodes.bullet_list.create({ marker: "-" }, [item]);
    return state.tr.replaceWith($start.before(), Math.max($start.after(), end), list);
  });

  const bulletRule = wrappingInputRule(/^\s*([-+*])\s$/, emdeSchema.nodes.bullet_list, (m) => ({
    marker: m[1],
  }));
  const orderedRule = wrappingInputRule(
    /^(\d+)\.\s$/,
    emdeSchema.nodes.ordered_list,
    (match) => ({ order: +match[1] }),
    (match, node) => node.childCount + node.attrs.order === +match[1]
  );
  const codeBlockRule = textblockTypeInputRule(
    /^```([a-zA-Z0-9_+-]*)\s$/,
    emdeSchema.nodes.code_block,
    (match) => ({
      language: (match[1] || "").toLowerCase(),
      info: match[1] || "",
      fence: "```",
      live: false,
    })
  );
  const hrRule = new InputRule(/^---\s$/, (state, _m, start) => {
    const $start = state.doc.resolve(start);
    const hr = emdeSchema.nodes.horizontal_rule.create();
    const para = emdeSchema.nodes.paragraph.create();
    return state.tr.replaceWith($start.before(), $start.after(), [hr, para]);
  });
  const inlineMathRule = new InputRule(/(?<!\\)\$([^$\s][^$]*?)\$$/, (state, match, start, end) => {
    const latex = match[1].trim();
    if (!latex) return null;
    return state.tr.replaceWith(start, end, emdeSchema.nodes.math_inline.create({ latex }));
  });

  const calloutRule = new InputRule(
    /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s$/i,
    (state, match, start, end) => {
      const kind = normalizeCalloutKind(match[1]);
      if (!kind) return null;
      const $start = state.doc.resolve(start);
      for (let d = $start.depth; d > 0; d--) {
        const ancestor = $start.node(d);
        if (ancestor.type === emdeSchema.nodes.blockquote) {
          const bqPos = $start.before(d);
          const tr = state.tr.delete(start, end);
          tr.setNodeMarkup(bqPos, undefined, { ...ancestor.attrs, callout: kind });
          return tr;
        }
      }
      return null;
    }
  );

  const boldRule = markRule(/\*\*([^*]+)\*\*$/, emdeSchema.marks.strong);
  const italicRule = markRule(/(?<!\*)\*(?!\*)([^*\s][^*]*?)(?<!\*)\*$/, emdeSchema.marks.em);
  const strikeRule = markRule(/~~([^~]+)~~$/, emdeSchema.marks.strike);
  const highlightRule = markRule(
    /(?<!=)==(?![=\s])([^=\n]+?)(?<![=\s])==(?!=)$/,
    emdeSchema.marks.highlight
  );
  const inlineCodeRule = markRule(/`([^`]+)`$/, emdeSchema.marks.code);

  const rawPlugin = inputRules({
    rules: [
      headingRule,
      calloutRule,
      blockquoteRule,
      taskItemRule,
      bulletRule,
      orderedRule,
      codeBlockRule,
      hrRule,
      inlineMathRule,
      boldRule,
      italicRule,
      strikeRule,
      highlightRule,
      inlineCodeRule,
    ],
  });

  const origHandleTextInput = rawPlugin.props.handleTextInput;
  if (origHandleTextInput) {
    rawPlugin.props.handleTextInput = function (view, from, to, text, deflt) {
      if (isImeComposing(view)) return false;
      return origHandleTextInput.call(this, view, from, to, text, deflt);
    };
  }
  return rawPlugin;
}

export function flashElement(el: HTMLElement | null) {
  if (!el) return;
  el.classList.remove("emde-jump-flash");
  void el.offsetWidth;
  el.classList.add("emde-jump-flash");
  setTimeout(() => el.classList.remove("emde-jump-flash"), 1100);
}

/**
 * Picks a calm initial cursor position on the first editable textblock (heading/paragraph)
 * so opening a file NEVER auto-selects the top Frontmatter atom or pops a floating toolbar.
 */
export function findInitialSafeSelection(doc: PMNode): Selection {
  let pos = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.isTextblock) {
      return TextSelection.create(doc, pos + 1);
    }
    pos += child.nodeSize;
  }
  return Selection.atStart(doc);
}

export {
  isSourceAnchorComment,
  parseSourceAnchorMeta,
  type SourceAnchorMeta,
} from "@/utils/anchorComment";
