import { identifierAt } from "@/services/references";
import { Plugin, PluginKey, Selection, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import {
  inputRules,
  textblockTypeInputRule,
  wrappingInputRule,
  InputRule,
} from "prosemirror-inputrules";
import { isInTable } from "prosemirror-tables";
import type { Node as PMNode } from "prosemirror-model";
import type { OutlineItem } from "@/types/emde";
import { emdeSchema, normalizeCalloutKind } from "./schema";
import { isImeComposing } from "./imeGuard";
import { META_AUTO_FOCUS_CODE, META_AUTO_OPEN_LANG_PICKER } from "./typoraKeymap";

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
    const remainingMarks = (state.storedMarks ?? state.doc.resolve(start).marks()).filter(
      (m) => m.type !== markType
    );
    tr.setStoredMarks(remainingMarks);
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
    if ($start.parent.type !== emdeSchema.nodes.paragraph || isInTable(state)) return null;
    const item = emdeSchema.nodes.list_item.create({ checked }, [
      emdeSchema.nodes.paragraph.create(),
    ]);
    const list = emdeSchema.nodes.bullet_list.create({ marker: "-" }, [item]);
    return state.tr.replaceWith($start.before(), Math.max($start.after(), end), list);
  });

  // Inside an existing bullet list item, typing `[ ] ` or `[x] ` converts that item to a task checkbox
  const listCheckboxRule = new InputRule(/^\[([ xX])\]\s$/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== emdeSchema.nodes.paragraph || $start.depth < 2) return null;
    const itemDepth = $start.depth - 1;
    const item = $start.node(itemDepth);
    if (item.type !== emdeSchema.nodes.list_item || $start.index(itemDepth) !== 0) return null;
    const checked = match[1].toLowerCase() === "x";
    const tr = state.tr.delete(start, end);
    tr.setNodeMarkup($start.before(itemDepth), undefined, { ...item.attrs, checked });
    return tr;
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

  // Instant Typora-style fence: typing the 3rd backtick/tilde (` ``` ` or `~~~`) on an empty line
  // immediately creates a code block and focuses the language input (`c` + Enter -> C code line 1).
  const instantFenceRule = new InputRule(/^(```|~~~)$/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if (
      $start.parent.type !== emdeSchema.nodes.paragraph ||
      $start.parentOffset !== 0 ||
      end !== $start.end() ||
      isInTable(state)
    ) {
      return null;
    }
    const parentDepth = $start.depth - 1;
    const parentNode = $start.node(parentDepth);
    const childIdx = $start.index(parentDepth);
    if (!parentNode.canReplaceWith(childIdx, childIdx + 1, emdeSchema.nodes.code_block)) {
      return null;
    }
    const blockStart = $start.before();
    const blockEnd = $start.after();
    const fence = match[1].startsWith("~") ? "~~~" : "```";
    const codeNode = emdeSchema.nodes.code_block.create({
      language: "",
      info: "",
      fence,
      live: false,
    });
    const tr = state.tr.replaceWith(blockStart, blockEnd, codeNode);
    tr.setSelection(TextSelection.create(tr.doc, blockStart + 1));
    tr.setMeta(META_AUTO_OPEN_LANG_PICKER, blockStart);
    return tr;
  });

  // Secondary rule: ` ```lang ` + Space (when fence was pasted or undone and user appends language + Space)
  const codeBlockRule = new InputRule(
    /^(```|~~~)([a-zA-Z0-9_+.#-]+)\s$/,
    (state, match, start, end) => {
      const $start = state.doc.resolve(start);
      if ($start.parent.type !== emdeSchema.nodes.paragraph || $start.parentOffset !== 0 || isInTable(state)) {
        return null;
      }
      const parentDepth = $start.depth - 1;
      if (
        !$start
          .node(parentDepth)
          .canReplaceWith($start.index(parentDepth), $start.index(parentDepth) + 1, emdeSchema.nodes.code_block)
      ) {
        return null;
      }
      const blockStart = $start.before();
      const blockEnd = Math.max($start.after(), end);
      const fence = match[1].startsWith("~") ? "~~~" : "```";
      const info = match[2] || "";
      const language = info.toLowerCase();
      const codeNode = emdeSchema.nodes.code_block.create({
        language,
        info,
        fence,
        live: false,
      });
      const tr = state.tr.replaceWith(blockStart, blockEnd, codeNode);
      tr.setSelection(TextSelection.create(tr.doc, blockStart + 1));
      tr.setMeta(META_AUTO_FOCUS_CODE, blockStart);
      return tr;
    }
  );
  const hrRule = new InputRule(/^(?:---|\*\*\*|___)\s$/, (state, _m, start) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type !== emdeSchema.nodes.paragraph || isInTable(state)) return null;
    const hr = emdeSchema.nodes.horizontal_rule.create();
    const para = emdeSchema.nodes.paragraph.create();
    const tr = state.tr.replaceWith($start.before(), $start.after(), [hr, para]);
    tr.setSelection(TextSelection.create(tr.doc, Math.min($start.before() + hr.nodeSize + 1, tr.doc.content.size - 1)));
    return tr;
  });
  const inlineMathRule = new InputRule(/(?<!\\)\$([^$\s][^$]*?)\$$/, (state, match, start, end) => {
    const latex = match[1].trim();
    if (!latex) return null;
    return state.tr.replaceWith(start, end, emdeSchema.nodes.math_inline.create({ latex }));
  });
  const inlineImageRule = new InputRule(/!\[([^\]]*)\]\(([^)\s]+)\)$/, (state, match, start, end) => {
    const alt = match[1] || "";
    const src = match[2].trim();
    if (!src) return null;
    return state.tr.replaceWith(start, end, emdeSchema.nodes.image.create({ src, alt }));
  });
  const inlineLinkRule = new InputRule(
    /(?<!!)\[([^\]]+)\]\(([^)\s]+)\)$/,
    (state, match, start, end) => {
      const label = match[1];
      const href = match[2].trim();
      if (!label || !href) return null;
      const linkMark = emdeSchema.marks.link.create({ href });
      const tr = state.tr.replaceWith(start, end, emdeSchema.text(label, [linkMark]));
      tr.removeStoredMark(emdeSchema.marks.link);
      return tr;
    }
  );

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
  const supRule = markRule(/(?<!\\|\^)\^([^\s^]+)\^$/, emdeSchema.marks.sup);
  const subRule = markRule(/(?<!\\|~)~([^\s~]+)~$/, emdeSchema.marks.sub);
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
      listCheckboxRule,
      bulletRule,
      orderedRule,
      instantFenceRule,
      codeBlockRule,
      hrRule,
      inlineImageRule,
      inlineLinkRule,
      inlineMathRule,
      boldRule,
      italicRule,
      strikeRule,
      supRule,
      subRule,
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
    if (child.isTextblock && !child.type.spec.code) {
      return TextSelection.create(doc, pos + 1);
    }
    pos += child.nodeSize;
  }
  pos = 0;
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
