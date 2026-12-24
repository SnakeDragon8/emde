import { lift, setBlockType } from "prosemirror-commands";
import type { MarkType, Node as PMNode } from "prosemirror-model";
import { liftListItem, splitListItem } from "prosemirror-schema-list";
import {
  type Command,
  type EditorState,
  NodeSelection,
  Plugin,
  Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { goToNextCell, isInTable, selectedRect, TableMap } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { isImeComposing } from "./imeGuard";
import { addRowAfter } from "./pmCommands";
import {
  META_AUTO_FOCUS_CODE,
  META_AUTO_OPEN_EDIT,
  META_AUTO_OPEN_LANG_PICKER,
} from "./pmMeta";
import { emdeSchema } from "./schema";

export { META_AUTO_FOCUS_CODE, META_AUTO_OPEN_EDIT, META_AUTO_OPEN_LANG_PICKER };

const FENCE_LINE_RE = /^\s*(```|~~~)([a-zA-Z0-9_+.# -]*)$/;
const HR_LINE_RE = /^(?:---+|\*\*\*+|___+)$/;
const QUICK_TABLE_LINE_RE = /^\|(.+)\|$/;

const WRAP_BRACKET_PAIRS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  '"': '"',
  "'": "'",
};

const ESCAPABLE_INLINE_MARKS = new Set([
  "code",
  "strong",
  "em",
  "strike",
  "highlight",
  "underline",
  "kbd",
  "sub",
  "sup",
  "link",
]);

function splitTableCells(inner: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length && inner[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (inner[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += inner[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function canReplaceBlockAt(
  state: EditorState,
  blockDepth: number,
  nodeType: PMNode["type"]
): boolean {
  if (blockDepth < 1) return false;
  const $from = state.selection.$from;
  const parent = $from.node(blockDepth - 1);
  const idx = $from.index(blockDepth - 1);
  return parent.canReplaceWith(idx, idx + 1, nodeType);
}

/**
 * Exits the enclosing GFM table upward (`dir = -1`) or downward (`dir = 1`):
 * - Moves cleanly to the adjacent block if one exists outside the table.
 * - If the table sits at the very start or end of its container/document, atomically inserts a
 *   fresh empty paragraph outside the table and places the caret inside it (1 Ctrl+Z undoes).
 */
export function exitTableToAdjacentBlock(dir: -1 | 1): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    const { $from } = state.selection;
    let tableDepth = -1;
    for (let d = $from.depth; d > 0; d--) {
      if ($from.node(d).type === emdeSchema.nodes.table) {
        tableDepth = d;
        break;
      }
    }
    if (tableDepth < 1) return false;

    const tablePos = $from.before(tableDepth);
    const tableEnd = $from.after(tableDepth);
    const parentDepth = tableDepth - 1;
    const containerStart = $from.start(parentDepth);
    const containerEnd = $from.end(parentDepth);

    if (dispatch) {
      if (dir > 0) {
        if (tableEnd < containerEnd) {
          const nextNode = state.doc.nodeAt(tableEnd);
          if (nextNode?.type === emdeSchema.nodes.code_block) {
            dispatch(
              state.tr
                .setSelection(TextSelection.create(state.doc, tableEnd + 1))
                .scrollIntoView()
            );
            return true;
          }
          const near = Selection.near(state.doc.resolve(tableEnd), 1);
          if (near.from >= tableEnd) {
            dispatch(state.tr.setSelection(near).scrollIntoView());
            return true;
          }
        }
        const para = emdeSchema.nodes.paragraph.create();
        const tr = state.tr.insert(tableEnd, para);
        tr.setSelection(TextSelection.create(tr.doc, tableEnd + 1));
        dispatch(tr.scrollIntoView());
      } else {
        if (tablePos > containerStart) {
          const prevNode = state.doc.resolve(tablePos).nodeBefore;
          if (prevNode?.type === emdeSchema.nodes.code_block) {
            dispatch(
              state.tr
                .setSelection(TextSelection.create(state.doc, tablePos - 1))
                .scrollIntoView()
            );
            return true;
          }
          const near = Selection.near(state.doc.resolve(tablePos), -1);
          if (near.to <= tablePos) {
            dispatch(state.tr.setSelection(near).scrollIntoView());
            return true;
          }
        }
        const para = emdeSchema.nodes.paragraph.create();
        const tr = state.tr.insert(tablePos, para);
        tr.setSelection(TextSelection.create(tr.doc, tablePos + 1));
        dispatch(tr.scrollIntoView());
      }
    }
    return true;
  };
}

/**
 * Allows `ArrowUp` on the first line of the first table row and `ArrowDown` on the last line of
 * the last table row to escape smoothly out of the table (synthesizing a leading/trailing
 * paragraph when the table is at the document boundary).
 */
export function handleTableVerticalEscape(dir: -1 | 1): Command {
  return (state, dispatch, view) => {
    const { selection } = state;
    if (!isInTable(state) || !selection.empty || !(selection instanceof TextSelection)) {
      return false;
    }
    const { $from } = selection;
    let cellDepth = -1;
    for (let d = $from.depth; d > 0; d--) {
      const t = $from.node(d).type;
      if (t === emdeSchema.nodes.table_cell || t === emdeSchema.nodes.table_header) {
        cellDepth = d;
        break;
      }
    }
    if (cellDepth < 1) return false;

    const cellNode = $from.node(cellDepth);
    const paraIdx = $from.index(cellDepth);
    if (dir < 0 && paraIdx > 0) return false;
    if (dir > 0 && paraIdx < cellNode.childCount - 1) return false;
    if (view && !view.endOfTextblock(dir > 0 ? "down" : "up")) return false;

    try {
      const rect = selectedRect(state);
      if (dir < 0 && rect.top > 0) return false;
      if (dir > 0 && rect.bottom < rect.map.height) return false;
    } catch {
      return false;
    }

    return exitTableToAdjacentBlock(dir)(state, dispatch, view);
  };
}

/**
 * Typora-grade smart Enter handler:
 * 1. Inside GFM tables: moves down to the next row (same column), and on the last row exits cleanly
 *    into the block/paragraph below (Shift+Enter inserts in-cell `<br>`, Ctrl+Enter adds a row).
 * 2. Block triggers on Enter: ` ```lang `, `$$`, `---`/`***`/`___`, and `| Col1 | Col2 |` quick table
 * 3. Blockquote / Callout double-Enter clean exit on trailing empty paragraph
 * 4. Task-aware `splitListItem` (splits `- [x] done` into `- [ ] |` instead of dropping checkbox or copying checked)
 */
export const handleSmartEnter: Command = (state, dispatch, view) => {
  const { selection } = state;
  if (!selection.empty || !(selection instanceof TextSelection)) return false;
  const { $from } = selection;

  // 0. Inside GFM tables: Enter advances to next row (same col) or exits table cleanly on the last row
  if (isInTable(state)) {
    try {
      const rect = selectedRect(state);
      if (rect.bottom < rect.map.height) {
        if (dispatch) {
          const nextCellOffset = rect.map.positionAt(rect.bottom, rect.left, rect.table);
          const cellAbsPos = rect.tableStart + nextCellOffset;
          const cellNode = state.doc.nodeAt(cellAbsPos);
          const targetPos = cellNode
            ? Math.min(cellAbsPos + cellNode.nodeSize - 2, state.doc.content.size - 1)
            : Math.min(cellAbsPos + 2, state.doc.content.size - 1);
          dispatch(
            state.tr
              .setSelection(TextSelection.near(state.doc.resolve(targetPos), -1))
              .scrollIntoView()
          );
        }
        return true;
      }
      return exitTableToAdjacentBlock(1)(state, dispatch, view);
    } catch {
      return false;
    }
  }

  // 1. Paragraph-level Markdown block triggers (only when cursor is at the end of a non-table paragraph)
  if (
    $from.parent.type === emdeSchema.nodes.paragraph &&
    $from.parentOffset === $from.parent.content.size &&
    !isInTable(state)
  ) {
    const text = $from.parent.textContent;
    const blockStart = $from.before();
    const blockEnd = $from.after();

    // 1a. Code fence fallback (` ```c ` + Enter or ` ``` ` + Enter)
    const fenceMatch = text.match(FENCE_LINE_RE);
    if (fenceMatch && canReplaceBlockAt(state, $from.depth, emdeSchema.nodes.code_block)) {
      if (dispatch) {
        const fence = fenceMatch[1].startsWith("~") ? "~~~" : "```";
        const info = fenceMatch[2].trim();
        const language = (info.split(/\s+/)[0] || "").toLowerCase();
        const live = /\blive\b/.test(info);
        const codeNode = emdeSchema.nodes.code_block.create({ language, info, fence, live });
        const tr = state.tr.replaceWith(blockStart, blockEnd, codeNode);
        tr.setSelection(TextSelection.create(tr.doc, blockStart + 1));
        tr.setMeta(language ? META_AUTO_FOCUS_CODE : META_AUTO_OPEN_LANG_PICKER, blockStart);
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    // 1b. Display Math block (`$$` + Enter -> creates math_block and auto-opens LaTeX editor)
    if (text.trim() === "$$" && canReplaceBlockAt(state, $from.depth, emdeSchema.nodes.math_block)) {
      if (dispatch) {
        const mathNode = emdeSchema.nodes.math_block.create({ latex: "" });
        const tr = state.tr.replaceWith(blockStart, blockEnd, mathNode);
        tr.setSelection(NodeSelection.create(tr.doc, blockStart));
        tr.setMeta(META_AUTO_OPEN_EDIT, blockStart);
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    // 1c. Horizontal rule (`---` / `***` / `___` + Enter -> hr + fresh paragraph below)
    if (
      HR_LINE_RE.test(text.trim()) &&
      canReplaceBlockAt(state, $from.depth, emdeSchema.nodes.horizontal_rule)
    ) {
      if (dispatch) {
        const hr = emdeSchema.nodes.horizontal_rule.create();
        const para = emdeSchema.nodes.paragraph.create();
        const tr = state.tr.replaceWith(blockStart, blockEnd, [hr, para]);
        const caretPos = Math.min(blockStart + hr.nodeSize + 1, tr.doc.content.size - 1);
        tr.setSelection(TextSelection.create(tr.doc, caretPos));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    // 1d. Quick GFM Table (`| Col1 | Col2 |` + Enter -> header + empty body row, caret in body row col 0)
    const tableMatch = text.trim().match(QUICK_TABLE_LINE_RE);
    if (tableMatch && canReplaceBlockAt(state, $from.depth, emdeSchema.nodes.table)) {
      const headers = splitTableCells(tableMatch[1]);
      if (headers.length >= 2 && headers.some((h) => h.length > 0)) {
        if (dispatch) {
          const thCells = headers.map((h) =>
            emdeSchema.nodes.table_header.create(
              null,
              emdeSchema.nodes.paragraph.create(null, h ? [emdeSchema.text(h)] : [])
            )
          );
          const tdCells = headers.map(() =>
            emdeSchema.nodes.table_cell.create(null, emdeSchema.nodes.paragraph.create())
          );
          const tableNode = emdeSchema.nodes.table.create(null, [
            emdeSchema.nodes.table_row.create(null, thCells),
            emdeSchema.nodes.table_row.create(null, tdCells),
          ]);
          const tr = state.tr.replaceWith(blockStart, blockEnd, tableNode);
          const map = TableMap.get(tableNode);
          const firstBodyCellOffset = map.positionAt(1, 0, tableNode);
          // tableStart = blockStart + 1; inside cell -> paragraph -> text start (+2)
          const caretPos = Math.min(
            blockStart + 1 + firstBodyCellOffset + 2,
            tr.doc.content.size - 1
          );
          tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
          dispatch(tr.scrollIntoView());
        }
        return true;
      }
    }
  }

  // 2. Exit blockquote / callout cleanly when pressing Enter on a trailing empty paragraph
  if (
    $from.parent.type === emdeSchema.nodes.paragraph &&
    $from.parent.content.size === 0 &&
    $from.depth >= 2
  ) {
    const parentDepth = $from.depth - 1;
    const parentNode = $from.node(parentDepth);
    if (parentNode.type === emdeSchema.nodes.blockquote) {
      const idxInBq = $from.index(parentDepth);
      if (idxInBq === parentNode.childCount - 1) {
        if (dispatch) {
          const bqPos = $from.before(parentDepth);
          const bqEnd = $from.after(parentDepth);
          const para = emdeSchema.nodes.paragraph.create();
          let tr: Transaction;
          if (parentNode.childCount === 1) {
            tr = state.tr.replaceWith(bqPos, bqEnd, para);
            tr.setSelection(TextSelection.create(tr.doc, bqPos + 1));
          } else {
            const emptyParaStart = $from.before();
            const emptyParaEnd = $from.after();
            tr = state.tr.delete(emptyParaStart, emptyParaEnd);
            const mappedBqEnd = tr.mapping.map(bqEnd);
            tr.insert(mappedBqEnd, para);
            tr.setSelection(TextSelection.create(tr.doc, mappedBqEnd + 1));
          }
          dispatch(tr.scrollIntoView());
        }
        return true;
      }
    }
  }

  // 3. Task-aware splitListItem: splitting a non-empty task item keeps the next item as unchecked `[ ]`
  let taskItemDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type === emdeSchema.nodes.list_item) {
      if (typeof n.attrs.checked === "boolean") {
        taskItemDepth = d;
      }
      break;
    }
  }

  if (taskItemDepth > 0) {
    const item = $from.node(taskItemDepth);
    const isEmptyItem = item.childCount === 1 && item.firstChild?.content.size === 0;
    if (!isEmptyItem) {
      return splitListItem(emdeSchema.nodes.list_item)(
        state,
        dispatch
          ? (tr) => {
              const $next = tr.selection.$from;
              for (let d = $next.depth; d > 0; d--) {
                const n = $next.node(d);
                if (n.type === emdeSchema.nodes.list_item) {
                  tr.setNodeMarkup($next.before(d), undefined, { ...n.attrs, checked: false });
                  break;
                }
              }
              dispatch(tr.scrollIntoView());
            }
          : undefined
      );
    }
  }

  return splitListItem(emdeSchema.nodes.list_item)(state, dispatch);
};

/**
 * Typora-grade smart Backspace at the very start of a block (`parentOffset === 0`):
 * - Heading -> Paragraph
 * - First paragraph of list item -> Lift one level (or unwrap to paragraph)
 * - First paragraph of blockquote/callout -> Lift out of blockquote
 */
export const handleSmartBackspace: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty || !(selection instanceof TextSelection)) return false;
  const { $from } = selection;
  if ($from.parentOffset !== 0) return false;

  if ($from.parent.type === emdeSchema.nodes.heading) {
    return setBlockType(emdeSchema.nodes.paragraph)(state, dispatch);
  }

  if ($from.depth >= 2) {
    const parentDepth = $from.depth - 1;
    const parent = $from.node(parentDepth);
    if (parent.type === emdeSchema.nodes.list_item && $from.index(parentDepth) === 0) {
      return liftListItem(emdeSchema.nodes.list_item)(state, dispatch);
    }
    if (parent.type === emdeSchema.nodes.blockquote && $from.index(parentDepth) === 0) {
      return lift(state, dispatch);
    }
  }

  return false;
};

/**
 * Typora-grade Tab inside GFM tables: moves to next cell, and on the very last cell
 * atomically appends a new row and places caret in its first cell (one Ctrl+Z undoes it).
 */
export const handleSmartTableTab: Command = (state, dispatch, view) => {
  if (!isInTable(state)) return false;
  if (goToNextCell(1)(state, dispatch, view)) return true;
  return addRowAfter(state, dispatch, view);
};

/**
 * Allows pressing ArrowRight at the very end of an inline-code / formatted span at EOL
 * to step cleanly out into unformatted prose instead of staying trapped inside the mark.
 */
export const handleExitInlineMarkRight: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty || !(selection instanceof TextSelection)) return false;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parentOffset !== $from.parent.content.size) {
    return false;
  }
  const active = state.storedMarks ?? $from.marks();
  if (!active.some((m) => ESCAPABLE_INLINE_MARKS.has(m.type.name))) {
    return false;
  }
  if (dispatch) {
    dispatch(state.tr.setStoredMarks([]));
  }
  return true;
};

export const selectCurrentLine: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if (!$from.parent.isTextblock) return false;
  const from = $from.start();
  const to = $from.end();
  if (dispatch) {
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
  }
  return true;
};

export const selectCurrentWord: Command = (state, dispatch) => {
  const { $from } = state.selection;
  if (!$from.parent.isTextblock) return false;
  // Map inline leaf atoms (`math_inline`, `image`, `hard_break`) to 1-char `\uFFFC` placeholders
  // so character indices stay strictly 1:1 with ProseMirror block-relative document offsets.
  const text = $from.parent.textBetween(0, $from.parent.content.size, "\uFFFC", "\uFFFC");
  if (!text) return false;
  const offset = $from.parentOffset;
  const blockStart = $from.start();

  const isAsciiWord = (ch: string) => /[A-Za-z0-9_]/.test(ch);
  const isCjk = (ch: string) => /[\u4e00-\u9fa5]/.test(ch);

  const probe = offset < text.length && (isAsciiWord(text[offset]) || isCjk(text[offset]))
    ? offset
    : offset > 0
    ? offset - 1
    : 0;
  const ch = text[probe];
  if (!ch || ch === "\uFFFC" || /\s/.test(ch)) return false;

  let start = probe;
  let end = probe + 1;
  if (isAsciiWord(ch)) {
    while (start > 0 && isAsciiWord(text[start - 1])) start--;
    while (end < text.length && isAsciiWord(text[end])) end++;
  } else if (isCjk(ch)) {
    while (start > 0 && isCjk(text[start - 1])) start--;
    while (end < text.length && isCjk(text[end])) end++;
  }

  if (dispatch) {
    dispatch(
      state.tr.setSelection(TextSelection.create(state.doc, blockStart + start, blockStart + end))
    );
  }
  return true;
};

/**
 * Promote (+1: paragraph -> H6, H6 -> H5 ... H2 -> H1) or demote (-1: H1 -> H2 ... H6 -> paragraph)
 * the current heading/paragraph block.
 */
export function adjustHeadingLevel(delta: -1 | 1): Command {
  return (state, dispatch) => {
    if (isInTable(state)) return false;
    const parent = state.selection.$from.parent;
    if (parent.type === emdeSchema.nodes.heading) {
      const level = Number(parent.attrs.level) || 1;
      const next = delta > 0 ? Math.max(1, level - 1) : level + 1;
      if (next > 6) {
        return setBlockType(emdeSchema.nodes.paragraph)(state, dispatch);
      }
      if (next === level) return true;
      return setBlockType(emdeSchema.nodes.heading, { level: next })(state, dispatch);
    }
    if (parent.type === emdeSchema.nodes.paragraph && delta > 0) {
      return setBlockType(emdeSchema.nodes.heading, { level: 6 })(state, dispatch);
    }
    return false;
  };
}

function applySelectionMarkWrap(
  view: EditorView,
  from: number,
  to: number,
  markType: MarkType
): boolean {
  const { state } = view;
  const tr = state.tr.addMark(from, to, markType.create());
  tr.setSelection(TextSelection.create(tr.doc, from, to));
  tr.removeStoredMark(markType);
  view.dispatch(tr);
  return true;
}

/**
 * Selection auto-wrap plugin for prose editing:
 * Selecting text (e.g. `UART_Init`) and pressing:
 * - `` ` `` -> inline code mark
 * - `*` -> italic (or upgrades italic -> bold on second `*`)
 * - `~` -> strikethrough
 * - `=` -> highlight (`==...==`)
 * - `$` -> inline math (`$...$`)
 * - `(`, `[`, `{`, `"`, `'` -> wraps with matching delimiter pair keeping inner text selected
 */
export function createSelectionWrapPlugin(): Plugin {
  return new Plugin({
    props: {
      handleTextInput(view, from, to, text) {
        if (!view.editable || isImeComposing(view) || from >= to || text.length !== 1) {
          return false;
        }
        const { state } = view;
        const $from = state.doc.resolve(from);
        const $to = state.doc.resolve(to);
        if (
          !$from.sameParent($to) ||
          !$from.parent.isTextblock ||
          $from.parent.type === emdeSchema.nodes.code_block
        ) {
          return false;
        }

        if (text === "`") {
          return applySelectionMarkWrap(view, from, to, emdeSchema.marks.code);
        }
        if (text === "*") {
          const hasEm = state.doc.rangeHasMark(from, to, emdeSchema.marks.em);
          const hasStrong = state.doc.rangeHasMark(from, to, emdeSchema.marks.strong);
          if (hasEm && !hasStrong) {
            const tr = state.tr
              .removeMark(from, to, emdeSchema.marks.em)
              .addMark(from, to, emdeSchema.marks.strong.create());
            tr.setSelection(TextSelection.create(tr.doc, from, to));
            tr.removeStoredMark(emdeSchema.marks.strong);
            view.dispatch(tr);
            return true;
          }
          return applySelectionMarkWrap(view, from, to, emdeSchema.marks.em);
        }
        if (text === "~") {
          return applySelectionMarkWrap(view, from, to, emdeSchema.marks.strike);
        }
        if (text === "^") {
          return applySelectionMarkWrap(view, from, to, emdeSchema.marks.sup);
        }
        if (text === "=") {
          return applySelectionMarkWrap(view, from, to, emdeSchema.marks.highlight);
        }
        if (text === "$") {
          const selectedText = state.doc.textBetween(from, to, "").trim();
          if (!selectedText || selectedText.includes("$") || selectedText.includes("\n")) {
            return false;
          }
          const mathNode = emdeSchema.nodes.math_inline.create({ latex: selectedText });
          const tr = state.tr.replaceWith(from, to, mathNode);
          tr.setSelection(TextSelection.create(tr.doc, from + mathNode.nodeSize));
          view.dispatch(tr);
          return true;
        }

        const close = WRAP_BRACKET_PAIRS[text];
        if (close) {
          const tr = state.tr.insertText(close, to, to).insertText(text, from, from);
          tr.setSelection(TextSelection.create(tr.doc, from + 1, to + 1));
          view.dispatch(tr);
          return true;
        }

        return false;
      },
    },
  });
}
