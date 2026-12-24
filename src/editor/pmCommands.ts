import { setBlockType, wrapIn } from "prosemirror-commands";
import { DOMSerializer, Fragment, type MarkType, type Node as PMNode } from "prosemirror-model";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import {
  type Command,
  type EditorState,
  NodeSelection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter as pmAddRowAfter,
  addRowBefore as pmAddRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  selectedRect,
  TableMap,
} from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { slugifyHeading } from "@/utils/linkTarget";
import {
  pulseSelectionCopy,
  readClipboardSafe,
  writeClipboardSafe,
} from "@/utils/copyFeedback";
import { extractPlainTextRange } from "./chipSelectionPlugin";
import { extractOutline } from "./editorPlugins";
import { serializeDocToMarkdown } from "./markdownRoundtrip";
import { emdeSchema } from "./schema";

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type ProseBlockKind =
  | { kind: "table" }
  | { kind: "horizontal_rule"; pos: number }
  | { kind: "heading"; level: HeadingLevel }
  | { kind: "paragraph" };

export type ProseListKind = "bullet" | "ordered" | "task" | null;

export interface ProseContextSnapshot {
  hasRangeSelection: boolean;
  activeMarks: {
    strong: boolean;
    em: boolean;
    code: boolean;
    link: boolean;
    strike: boolean;
    underline: boolean;
    highlight: boolean;
    sup?: boolean;
    sub?: boolean;
  };
  block: ProseBlockKind;
  inBlockquote: boolean;
  listKind: ProseListKind;
  canWrapBlock: boolean;
  canInsertBlock: boolean;
  canMoveRowUp: boolean;
  canMoveRowDown: boolean;
  canMoveColLeft: boolean;
  canMoveColRight: boolean;
}

export const HEADING_LABELS: Record<HeadingLevel, string> = {
  1: "一级标题",
  2: "二级标题",
  3: "三级标题",
  4: "四级标题",
  5: "五级标题",
  6: "六级标题",
};

export function isMarkActive(state: EditorState, markType: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) {
    return Boolean(markType.isInSet(state.storedMarks || $from.marks()));
  }
  return state.doc.rangeHasMark(from, to, markType);
}

interface TableSwapMetrics {
  table: PMNode;
  tablePos: number;
  tableStart: number;
  row: number;
  col: number;
  width: number;
  height: number;
  uniformGrid: boolean;
}

function getTableSwapMetrics(state: EditorState): TableSwapMetrics | null {
  if (!isInTable(state)) return null;
  try {
    const rect = selectedRect(state);
    const table = rect.table;
    const width = rect.map.width;
    const height = rect.map.height;
    let uniformGrid = height === table.childCount && width > 0;
    if (uniformGrid) {
      for (let r = 0; r < table.childCount; r++) {
        const rowNode = table.child(r);
        if (rowNode.childCount !== width) {
          uniformGrid = false;
          break;
        }
        for (let c = 0; c < rowNode.childCount; c++) {
          const cell = rowNode.child(c);
          if ((Number(cell.attrs.colspan) || 1) !== 1 || (Number(cell.attrs.rowspan) || 1) !== 1) {
            uniformGrid = false;
            break;
          }
        }
        if (!uniformGrid) break;
      }
    }
    return {
      table,
      tablePos: rect.tableStart - 1,
      tableStart: rect.tableStart,
      row: rect.top,
      col: rect.left,
      width,
      height,
      uniformGrid,
    };
  } catch {
    return null;
  }
}

export function inspectProseContext(state: EditorState): ProseContextSnapshot {
  const { selection } = state;
  const hasRangeSelection = !selection.empty && !(selection instanceof NodeSelection);
  const { $from } = selection;

  let block: ProseBlockKind;
  if (
    selection instanceof NodeSelection &&
    selection.node.type === emdeSchema.nodes.horizontal_rule
  ) {
    block = { kind: "horizontal_rule", pos: selection.from };
  } else if (isInTable(state)) {
    block = { kind: "table" };
  } else if ($from.parent.type === emdeSchema.nodes.heading) {
    const rawLevel = Number($from.parent.attrs.level) || 1;
    const level = Math.max(1, Math.min(6, rawLevel)) as HeadingLevel;
    block = { kind: "heading", level };
  } else {
    block = { kind: "paragraph" };
  }

  let inBlockquote = false;
  let listKind: ProseListKind = null;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (
      node.type === emdeSchema.nodes.table_cell ||
      node.type === emdeSchema.nodes.table_header
    ) {
      break;
    }
    if (node.type === emdeSchema.nodes.blockquote) {
      inBlockquote = true;
    }
    if (listKind === null && node.type === emdeSchema.nodes.list_item) {
      const parentList = d > 1 ? $from.node(d - 1) : null;
      if (typeof node.attrs.checked === "boolean") {
        listKind = "task";
      } else if (parentList?.type === emdeSchema.nodes.ordered_list) {
        listKind = "ordered";
      } else if (parentList?.type === emdeSchema.nodes.bullet_list) {
        listKind = "bullet";
      }
    }
  }

  const inTable = block.kind === "table";
  const onHr = block.kind === "horizontal_rule";
  const tableMetrics = inTable ? getTableSwapMetrics(state) : null;

  return {
    hasRangeSelection,
    activeMarks: {
      strong: isMarkActive(state, emdeSchema.marks.strong),
      em: isMarkActive(state, emdeSchema.marks.em),
      code: isMarkActive(state, emdeSchema.marks.code),
      link: isMarkActive(state, emdeSchema.marks.link),
      strike: isMarkActive(state, emdeSchema.marks.strike),
      underline: isMarkActive(state, emdeSchema.marks.underline),
      highlight: isMarkActive(state, emdeSchema.marks.highlight),
      sup: isMarkActive(state, emdeSchema.marks.sup),
      sub: isMarkActive(state, emdeSchema.marks.sub),
    },
    block,
    inBlockquote,
    listKind,
    canWrapBlock: !inTable && !onHr,
    canInsertBlock: !inTable,
    canMoveRowUp: Boolean(tableMetrics?.uniformGrid && tableMetrics.row > 1),
    canMoveRowDown: Boolean(
      tableMetrics?.uniformGrid &&
        tableMetrics.row >= 1 &&
        tableMetrics.row < tableMetrics.height - 1
    ),
    canMoveColLeft: Boolean(tableMetrics?.uniformGrid && tableMetrics.col > 0),
    canMoveColRight: Boolean(
      tableMetrics?.uniformGrid && tableMetrics.col < tableMetrics.width - 1
    ),
  };
}

export function setHeadingLevel(level: HeadingLevel): Command {
  return setBlockType(emdeSchema.nodes.heading, { level });
}

export function setParagraphBlock(): Command {
  return setBlockType(emdeSchema.nodes.paragraph);
}

export const toggleBlockquote: Command = (state, dispatch) => {
  if (isInTable(state)) return false;
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type === emdeSchema.nodes.blockquote) {
      if (dispatch) {
        const bqPos = $from.before(d);
        const origFrom = state.selection.from;
        const origTo = state.selection.to;
        const tr = state.tr.replaceWith(bqPos, bqPos + node.nodeSize, node.content);
        const mappedFrom = Math.min(
          Math.max(1, tr.mapping.map(origFrom, -1)),
          Math.max(1, tr.doc.content.size - 1)
        );
        const mappedTo = Math.min(
          Math.max(1, tr.mapping.map(origTo, -1)),
          Math.max(1, tr.doc.content.size - 1)
        );
        tr.setSelection(TextSelection.between(tr.doc.resolve(mappedFrom), tr.doc.resolve(mappedTo)));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
  }
  return wrapIn(emdeSchema.nodes.blockquote)(state, dispatch);
};

function findEnclosingList(
  state: EditorState
): { listDepth: number; listPos: number; listNode: PMNode; currentKind: Exclude<ProseListKind, null> } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (
      node.type === emdeSchema.nodes.table_cell ||
      node.type === emdeSchema.nodes.table_header
    ) {
      return null;
    }
    if (node.type === emdeSchema.nodes.list_item && d > 1) {
      const parentList = $from.node(d - 1);
      if (
        parentList.type === emdeSchema.nodes.bullet_list ||
        parentList.type === emdeSchema.nodes.ordered_list
      ) {
        const currentKind: Exclude<ProseListKind, null> =
          typeof node.attrs.checked === "boolean"
            ? "task"
            : parentList.type === emdeSchema.nodes.ordered_list
            ? "ordered"
            : "bullet";
        return {
          listDepth: d - 1,
          listPos: $from.before(d - 1),
          listNode: parentList,
          currentKind,
        };
      }
    }
  }
  return null;
}

export function toggleListKind(targetKind: Exclude<ProseListKind, null>): Command {
  return (state, dispatch) => {
    if (isInTable(state)) return false;
    const enclosing = findEnclosingList(state);

    // 1. Already in the same list kind -> lift out to paragraphs
    if (enclosing && enclosing.currentKind === targetKind) {
      return liftListItem(emdeSchema.nodes.list_item)(state, dispatch);
    }

    // 2. Inside a different list kind -> convert list type & task attrs atomically
    if (enclosing) {
      if (dispatch) {
        const { listPos, listNode } = enclosing;
        const origFrom = state.selection.from;
        const origTo = state.selection.to;
        const nextListType =
          targetKind === "ordered"
            ? emdeSchema.nodes.ordered_list
            : emdeSchema.nodes.bullet_list;
        const nextListAttrs =
          targetKind === "ordered" ? { order: 1, rawId: null } : { marker: "-", rawId: null };
        const convertedItems: PMNode[] = [];
        listNode.forEach((child) => {
          if (child.type === emdeSchema.nodes.list_item) {
            const nextChecked =
              targetKind === "task"
                ? typeof child.attrs.checked === "boolean"
                  ? child.attrs.checked
                  : false
                : null;
            convertedItems.push(
              emdeSchema.nodes.list_item.create({ ...child.attrs, checked: nextChecked }, child.content)
            );
          } else {
            convertedItems.push(child);
          }
        });
        const newList = nextListType.create(nextListAttrs, convertedItems);
        const tr = state.tr.replaceWith(listPos, listPos + listNode.nodeSize, newList);
        const clampPos = (p: number) => Math.max(1, Math.min(p, Math.max(1, tr.doc.content.size - 1)));
        tr.setSelection(
          TextSelection.between(
            tr.doc.resolve(clampPos(origFrom)),
            tr.doc.resolve(clampPos(origTo))
          )
        );
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    // 3. Not inside any list -> wrap cleanly
    if (targetKind === "ordered") {
      return wrapInList(emdeSchema.nodes.ordered_list, { order: 1 })(state, dispatch);
    }
    if (targetKind === "bullet") {
      return wrapInList(emdeSchema.nodes.bullet_list, { marker: "-" })(state, dispatch);
    }

    // Task list: wrap in bullet_list and mark created list_item(s) with checked: false in one transaction
    return wrapInList(emdeSchema.nodes.bullet_list, { marker: "-" })(
      state,
      dispatch
        ? (tr: Transaction) => {
            const $head = tr.selection.$from;
            for (let d = $head.depth; d > 0; d--) {
              const listNode = $head.node(d);
              if (listNode.type === emdeSchema.nodes.bullet_list) {
                const listPos = $head.before(d);
                let offset = listPos + 1;
                listNode.forEach((child) => {
                  if (child.type === emdeSchema.nodes.list_item) {
                    tr.setNodeMarkup(offset, undefined, { ...child.attrs, checked: false });
                  }
                  offset += child.nodeSize;
                });
                break;
              }
            }
            dispatch(tr.scrollIntoView());
          }
        : undefined
    );
  };
}

export const clearInlineFormatting: Command = (state, dispatch) => {
  const { from, to, empty } = state.selection;
  const allMarks = Object.values(emdeSchema.marks);
  if (dispatch) {
    let tr = state.tr;
    if (empty) {
      for (const m of allMarks) tr = tr.removeStoredMark(m);
    } else {
      for (const m of allMarks) tr = tr.removeMark(from, to, m);
    }
    dispatch(tr);
  }
  return true;
};

/* ==================== Table Row / Column Reorder & Serialization ==================== */

export function moveTableRow(direction: -1 | 1): Command {
  return (state, dispatch) => {
    const metrics = getTableSwapMetrics(state);
    if (!metrics || !metrics.uniformGrid) return false;
    const { table, tablePos, tableStart, row, col, height } = metrics;
    const targetRow = row + direction;
    // Never swap the GFM header row (row 0) with body rows
    if (row < 1 || targetRow < 1 || targetRow >= height) return false;

    if (dispatch) {
      const rows: PMNode[] = [];
      table.forEach((r) => rows.push(r));
      const tmp = rows[row];
      rows[row] = rows[targetRow];
      rows[targetRow] = tmp;

      const nextTable = table.type.create({ ...table.attrs, rawId: null }, rows);
      const tr = state.tr.replaceWith(tablePos, tablePos + table.nodeSize, nextTable);
      const nextMap = TableMap.get(nextTable);
      const cellRelPos = nextMap.positionAt(targetRow, col, nextTable);
      const caretPos = Math.min(tableStart + cellRelPos + 1, tr.doc.content.size - 1);
      tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export function moveTableColumn(direction: -1 | 1): Command {
  return (state, dispatch) => {
    const metrics = getTableSwapMetrics(state);
    if (!metrics || !metrics.uniformGrid) return false;
    const { table, tablePos, tableStart, row, col, width } = metrics;
    const targetCol = col + direction;
    if (targetCol < 0 || targetCol >= width) return false;

    if (dispatch) {
      const nextRows: PMNode[] = [];
      table.forEach((rowNode) => {
        const cells: PMNode[] = [];
        rowNode.forEach((c) => cells.push(c));
        const tmp = cells[col];
        cells[col] = cells[targetCol];
        cells[targetCol] = tmp;
        nextRows.push(rowNode.type.create(rowNode.attrs, cells));
      });

      const nextTable = table.type.create({ ...table.attrs, rawId: null }, nextRows);
      const tr = state.tr.replaceWith(tablePos, tablePos + table.nodeSize, nextTable);
      const nextMap = TableMap.get(nextTable);
      const cellRelPos = nextMap.positionAt(row, targetCol, nextTable);
      const caretPos = Math.min(tableStart + cellRelPos + 1, tr.doc.content.size - 1);
      tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

function findEnclosingTable(state: EditorState): { node: PMNode; pos: number } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const n = $from.node(d);
    if (n.type === emdeSchema.nodes.table) {
      return { node: n, pos: $from.before(d) };
    }
  }
  return null;
}

export function serializeCurrentTableMarkdown(state: EditorState): string | null {
  const hit = findEnclosingTable(state);
  if (!hit) return null;
  const cleanTable = hit.node.type.create({ ...hit.node.attrs, rawId: null }, hit.node.content);
  const tempDoc = emdeSchema.nodes.doc.create(null, [cleanTable]);
  return serializeDocToMarkdown(tempDoc, { eol: "\n", trailingNewline: false });
}

export const formatCurrentTable: Command = (state, dispatch) => {
  const hit = findEnclosingTable(state);
  if (!hit) return false;
  if (dispatch) {
    const cleanRows: PMNode[] = [];
    hit.node.forEach((rowNode) => {
      const cleanCells: PMNode[] = [];
      rowNode.forEach((cell) => {
        const cleanParas: PMNode[] = [];
        cell.forEach((para) => {
          if (para.isTextblock && para.childCount > 0) {
            const children: PMNode[] = [];
            para.forEach((child, _off, idx) => {
              let nextChild = child;
              if (child.isText && child.text) {
                let txt = child.text;
                if (idx === 0) txt = txt.replace(/^\s+/, "");
                if (idx === para.childCount - 1) txt = txt.replace(/\s+$/, "");
                if (!txt) return;
                nextChild = emdeSchema.text(txt, child.marks);
              }
              children.push(nextChild);
            });
            cleanParas.push(para.type.create(para.attrs, children));
          } else {
            cleanParas.push(para);
          }
        });
        cleanCells.push(cell.type.create(cell.attrs, cleanParas));
      });
      cleanRows.push(rowNode.type.create(rowNode.attrs, cleanCells));
    });
    const cleanTable = hit.node.type.create({ ...hit.node.attrs, rawId: null }, cleanRows);
    const tr = state.tr.replaceWith(hit.pos, hit.pos + hit.node.nodeSize, cleanTable);
    const caret = Math.min(state.selection.from, Math.max(1, tr.doc.content.size - 1));
    tr.setSelection(TextSelection.near(tr.doc.resolve(caret)));
    dispatch(tr);
  }
  return true;
};

/* ==================== Copy / Paste As (Markdown / HTML / Simplified / Plain) ==================== */

function wrapFragmentIntoDoc(fragment: Fragment): PMNode | null {
  if (fragment.childCount === 0) return null;
  const first = fragment.firstChild;
  if (!first) return null;

  if (first.isInline) {
    return emdeSchema.nodes.doc.create(null, [emdeSchema.nodes.paragraph.create(null, fragment)]);
  }
  if (first.type === emdeSchema.nodes.list_item) {
    return emdeSchema.nodes.doc.create(null, [
      emdeSchema.nodes.bullet_list.create({ marker: "-" }, fragment),
    ]);
  }
  if (first.type === emdeSchema.nodes.table_row) {
    return emdeSchema.nodes.doc.create(null, [emdeSchema.nodes.table.create(null, fragment)]);
  }
  if (
    first.type === emdeSchema.nodes.table_cell ||
    first.type === emdeSchema.nodes.table_header
  ) {
    return emdeSchema.nodes.doc.create(null, [
      emdeSchema.nodes.table.create(null, [emdeSchema.nodes.table_row.create(null, fragment)]),
    ]);
  }
  return emdeSchema.nodes.doc.createAndFill(null, fragment);
}

function clearRawIdsRecursively(node: PMNode): PMNode {
  const nextAttrs =
    node.attrs && "rawId" in node.attrs ? { ...node.attrs, rawId: null } : node.attrs;
  if (node.isLeaf) {
    return node.isText ? node : node.type.create(nextAttrs, null, node.marks);
  }
  const children: PMNode[] = [];
  node.forEach((child) => children.push(clearRawIdsRecursively(child)));
  return node.type.create(nextAttrs, children, node.marks);
}

export function serializeSelectionAsMarkdown(state: EditorState): string {
  const { selection } = state;
  if (selection.empty) return "";
  const slice = selection.content();
  const doc = wrapFragmentIntoDoc(slice.content);
  if (!doc) return extractPlainTextRange(state.doc, selection.from, selection.to);
  const cleanDoc = clearRawIdsRecursively(doc);
  return serializeDocToMarkdown(cleanDoc, { eol: "\n", trailingNewline: false });
}

export function serializeSelectionAsHtml(state: EditorState, simplified = false): string {
  const { selection } = state;
  if (selection.empty) return "";
  const slice = selection.content();
  const serializer = DOMSerializer.fromSchema(emdeSchema);
  const domFrag = serializer.serializeFragment(slice.content);
  const host = document.createElement("div");
  host.appendChild(domFrag);
  if (simplified) {
    host.querySelectorAll("*").forEach((el) => {
      el.removeAttribute("class");
      el.removeAttribute("style");
      for (const attr of Array.from(el.attributes)) {
        if (attr.name.startsWith("data-")) {
          el.removeAttribute(attr.name);
        }
      }
    });
  }
  return host.innerHTML;
}

export function copySelectionAsMarkdown(view: EditorView, hostEl?: HTMLElement | null): boolean {
  const md = serializeSelectionAsMarkdown(view.state);
  if (!md) return false;
  writeClipboardSafe(md);
  pulseSelectionCopy(hostEl?.querySelector(".emde-pm-selection-layer"));
  return true;
}

export function copySelectionAsHtml(view: EditorView, hostEl?: HTMLElement | null): boolean {
  const html = serializeSelectionAsHtml(view.state, false);
  if (!html) return false;
  writeClipboardSafe(html);
  pulseSelectionCopy(hostEl?.querySelector(".emde-pm-selection-layer"));
  return true;
}

export function copySelectionSimplified(view: EditorView, hostEl?: HTMLElement | null): boolean {
  const { selection, doc } = view.state;
  if (selection.empty) return false;
  const plain = extractPlainTextRange(doc, selection.from, selection.to);
  const html = serializeSelectionAsHtml(view.state, true);
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      });
      void navigator.clipboard.write([item]).catch(() => {
        writeClipboardSafe(plain);
      });
    } catch {
      writeClipboardSafe(plain);
    }
  } else {
    writeClipboardSafe(plain);
  }
  pulseSelectionCopy(hostEl?.querySelector(".emde-pm-selection-layer"));
  return true;
}

export function copySelectionAsPlainText(view: EditorView, hostEl?: HTMLElement | null): boolean {
  const { selection, doc } = view.state;
  if (selection.empty) return false;
  const plain = extractPlainTextRange(doc, selection.from, selection.to);
  writeClipboardSafe(plain);
  pulseSelectionCopy(hostEl?.querySelector(".emde-pm-selection-layer"));
  return true;
}

export function pastePlainTextIntoView(view: EditorView): void {
  void readClipboardSafe().then((clip) => {
    if (!clip) return;
    view.dispatch(view.state.tr.insertText(clip).scrollIntoView());
    view.focus();
  });
}

/* ==================== Context-Sensitive Block Insertion ==================== */

export function insertParagraphRelative(side: "before" | "after"): Command {
  return (state, dispatch) => {
    const { selection } = state;
    const $anchor = selection.$from;
    let insertPos: number;
    if (selection instanceof NodeSelection && $anchor.depth === 0) {
      insertPos = side === "before" ? selection.from : selection.to;
    } else {
      const depth = Math.min(1, $anchor.depth);
      insertPos = depth === 0 ? 0 : side === "before" ? $anchor.before(depth) : $anchor.after(depth);
    }

    if (dispatch) {
      const para = emdeSchema.nodes.paragraph.create();
      const tr = state.tr.insert(insertPos, para);
      tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}

export type InsertBlockKind =
  | "hr"
  | "table"
  | "code_block"
  | "math_block"
  | "mermaid"
  | "html_sandbox"
  | "frontmatter"
  | "footnote"
  | "link_ref"
  | "toc";

function createDefaultTableNode(): PMNode {
  const th = (t: string) =>
    emdeSchema.nodes.table_header.create(
      null,
      emdeSchema.nodes.paragraph.create(null, emdeSchema.text(t))
    );
  const td = (t: string) =>
    emdeSchema.nodes.table_cell.create(
      null,
      emdeSchema.nodes.paragraph.create(null, emdeSchema.text(t))
    );
  return emdeSchema.nodes.table.create(null, [
    emdeSchema.nodes.table_row.create(null, [th("字段"), th("说明"), th("备注")]),
    emdeSchema.nodes.table_row.create(null, [td("REG_A"), td("示例"), td("-")]),
    emdeSchema.nodes.table_row.create(null, [td("REG_B"), td("示例"), td("-")]),
  ]);
}

function buildTocBlock(doc: PMNode): PMNode {
  const headings = extractOutline(doc);
  if (headings.length === 0) {
    return emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("（当前文档暂无标题）")]);
  }
  const items = headings.map((h) => {
    const slug = slugifyHeading(h.text);
    const linkMark = emdeSchema.marks.link.create({ href: `#${slug}` });
    const indentPrefix = h.level > 1 ? "  ".repeat(Math.min(3, h.level - 1)) : "";
    const children: PMNode[] = [];
    if (indentPrefix) children.push(emdeSchema.text(indentPrefix));
    children.push(emdeSchema.text(h.text, [linkMark]));
    return emdeSchema.nodes.list_item.create(
      { checked: null },
      [emdeSchema.nodes.paragraph.create(null, children)]
    );
  });
  return emdeSchema.nodes.bullet_list.create({ marker: "-" }, items);
}

export function insertDocumentBlock(kind: InsertBlockKind, view: EditorView): boolean {
  const { state } = view;
  const { selection, doc } = state;

  // Frontmatter always lives at position 0; if already present, focus & open its editor
  if (kind === "frontmatter") {
    if (doc.firstChild?.type === emdeSchema.nodes.frontmatter) {
      view.dispatch(state.tr.setSelection(NodeSelection.create(doc, 0)).scrollIntoView());
      const domNode = view.nodeDOM(0) as HTMLElement | null;
      domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
      return true;
    }
    const fmNode = emdeSchema.nodes.frontmatter.create({
      content: "title: \ndate: " + new Date().toISOString().slice(0, 10),
    });
    const tr = state.tr.insert(0, fmNode);
    tr.setSelection(NodeSelection.create(tr.doc, 0));
    view.dispatch(tr.scrollIntoView());
    const domNode = view.nodeDOM(0) as HTMLElement | null;
    domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
    return true;
  }

  if (kind === "footnote") {
    const existingCount = (doc.textContent.match(/\[\^\d+\]/g) ?? []).length;
    const id = Math.floor(existingCount / 2) + 1;
    let tr = state.tr.insertText(`[^${id}]`);
    const defPara = emdeSchema.nodes.paragraph.create(null, [emdeSchema.text(`[^${id}]: `)]);
    const endPos = tr.doc.content.size;
    tr = tr.insert(endPos, defPara);
    tr.setSelection(TextSelection.create(tr.doc, endPos + 1 + `[^${id}]: `.length));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    return true;
  }

  if (kind === "link_ref") {
    let tr = state.tr.insertText("[链接文字][ref]");
    const defPara = emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("[ref]: https://")]);
    const endPos = tr.doc.content.size;
    tr = tr.insert(endPos, defPara);
    tr.setSelection(TextSelection.create(tr.doc, endPos + 1 + "[ref]: https://".length));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    return true;
  }

  if (isInTable(state)) return false;

  const $pos = selection.$from;
  const depth = Math.min(1, $pos.depth);
  const blockStart = depth === 0 ? 0 : $pos.before(depth);
  const blockEnd = depth === 0 ? doc.content.size : $pos.after(depth);
  const replaceEmptyPara =
    depth === 1 &&
    $pos.parent.type === emdeSchema.nodes.paragraph &&
    $pos.parent.content.size === 0;

  let nodesToInsert: PMNode[] = [];
  if (kind === "hr") {
    nodesToInsert = [
      emdeSchema.nodes.horizontal_rule.create(),
      emdeSchema.nodes.paragraph.create(),
    ];
  } else if (kind === "table") {
    nodesToInsert = [createDefaultTableNode()];
  } else if (kind === "code_block") {
    nodesToInsert = [
      emdeSchema.nodes.code_block.create({ language: "c", info: "c", fence: "```", live: false }),
    ];
  } else if (kind === "math_block") {
    nodesToInsert = [emdeSchema.nodes.math_block.create({ latex: "f(x) = a x + b" })];
  } else if (kind === "mermaid") {
    nodesToInsert = [
      emdeSchema.nodes.code_block.create(
        { language: "mermaid", info: "mermaid", fence: "```", live: false },
        [emdeSchema.text("flowchart LR\n  A[开始] --> B[处理] --> C[完成]")]
      ),
    ];
  } else if (kind === "html_sandbox") {
    nodesToInsert = [
      emdeSchema.nodes.code_block.create(
        { language: "html", info: "html live", fence: "```", live: true },
        [
          emdeSchema.text(
            '<!doctype html><html><body style="margin:0;padding:12px;font-family:sans-serif;background:var(--emde-bg);color:var(--emde-fg)"><div>交互卡片</div></body></html>'
          ),
        ]
      ),
    ];
  } else if (kind === "toc") {
    nodesToInsert = [buildTocBlock(doc)];
  }

  if (nodesToInsert.length === 0) return false;

  const insertAt = replaceEmptyPara ? blockStart : blockEnd;
  const tr = replaceEmptyPara
    ? state.tr.replaceWith(blockStart, blockEnd, nodesToInsert)
    : state.tr.insert(blockEnd, nodesToInsert);

  if (kind === "math_block") {
    tr.setSelection(NodeSelection.create(tr.doc, insertAt));
    view.dispatch(tr.scrollIntoView());
    const domNode = view.nodeDOM(insertAt) as HTMLElement | null;
    domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
    return true;
  }

  if (kind === "code_block") {
    const focusPos = Math.min(insertAt + 1, Math.max(1, tr.doc.content.size - 1));
    tr.setSelection(TextSelection.create(tr.doc, focusPos));
    view.dispatch(tr.scrollIntoView());
    const domNode = view.nodeDOM(insertAt) as HTMLElement | null;
    domNode?.dispatchEvent(new CustomEvent("emde-focus-code"));
    return true;
  }

  if (kind === "hr") {
    const paraPos = insertAt + nodesToInsert[0].nodeSize + 1;
    tr.setSelection(TextSelection.create(tr.doc, Math.min(paraPos, tr.doc.content.size - 1)));
  } else {
    const focusPos = Math.min(insertAt + 1, Math.max(1, tr.doc.content.size - 1));
    tr.setSelection(TextSelection.near(tr.doc.resolve(focusPos)));
  }

  view.dispatch(tr.scrollIntoView());
  view.focus();
  return true;
}

function addRowAndFocus(
  rawCmd: Command,
  resolveTargetRow: (rect: ReturnType<typeof selectedRect>) => number
): Command {
  return (state, dispatch, view) => {
    if (!isInTable(state)) return false;
    return rawCmd(
      state,
      dispatch
        ? (tr) => {
            try {
              const rect = selectedRect(state);
              const tablePos = rect.tableStart - 1;
              const nextTable = tr.doc.nodeAt(tablePos);
              if (nextTable && nextTable.type === emdeSchema.nodes.table) {
                const map = TableMap.get(nextTable);
                const targetRow = Math.max(0, Math.min(resolveTargetRow(rect), map.height - 1));
                const cellOffset = map.positionAt(targetRow, 0, nextTable);
                const caretPos = Math.min(rect.tableStart + cellOffset + 2, tr.doc.content.size - 1);
                tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)));
              }
            } catch {
              // Preserve default selection if table has irregular merged spans
            }
            dispatch(tr.scrollIntoView());
          }
        : undefined,
      view
    );
  };
}

/** Inserts a new table row below the active row and moves caret into column 0 of the new row. */
export const addRowAfter: Command = addRowAndFocus(pmAddRowAfter, (rect) => rect.bottom);

/** Inserts a new table row above the active row and moves caret into column 0 of the new row. */
export const addRowBefore: Command = addRowAndFocus(pmAddRowBefore, (rect) => rect.top);

export {
  addColumnAfter,
  addColumnBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
};
