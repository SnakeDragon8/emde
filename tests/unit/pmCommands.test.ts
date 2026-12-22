import { describe, expect, it } from "vitest";
import { EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import {
  clearInlineFormatting,
  formatCurrentTable,
  insertParagraphRelative,
  inspectProseContext,
  moveTableColumn,
  moveTableRow,
  serializeCurrentTableMarkdown,
  serializeSelectionAsHtml,
  serializeSelectionAsMarkdown,
  setHeadingLevel,
  setParagraphBlock,
  toggleBlockquote,
  toggleListKind,
} from "@/editor/pmCommands";
import { emdeSchema } from "@/editor/schema";

function makeState(md: string): EditorState {
  const { doc } = parseMarkdownToDoc(md);
  return EditorState.create({ doc });
}

function applyCmd(
  state: EditorState,
  cmd: (s: EditorState, d?: (tr: EditorState["tr"]) => void) => boolean
): EditorState {
  let next = state;
  const ok = cmd(state, (tr) => {
    next = state.apply(tr);
  });
  expect(ok).toBe(true);
  return next;
}

function findTextPos(state: EditorState, needle: string): { from: number; to: number } {
  let found: { from: number; to: number } | null = null;
  state.doc.descendants((node, pos) => {
    if (found) return false;
    if (node.isText && node.text) {
      const idx = node.text.indexOf(needle);
      if (idx >= 0) {
        found = { from: pos + idx, to: pos + idx + needle.length };
        return false;
      }
    }
    return true;
  });
  if (!found) throw new Error(`Text not found: ${needle}`);
  return found;
}

describe("pmCommands — Typora-grade ProseMirror transaction engine", () => {
  it("inspects heading levels, paragraphs, horizontal rules, and converts cleanly", () => {
    let st = makeState("## 寄存器定义\n\n---\n\n正文内容\n");
    const hPos = findTextPos(st, "寄存器定义");
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, hPos.from + 1)));

    const hCtx = inspectProseContext(st);
    expect(hCtx.block).toEqual({ kind: "heading", level: 2 });
    expect(hCtx.canWrapBlock).toBe(true);
    expect(hCtx.canInsertBlock).toBe(true);

    st = applyCmd(st, setHeadingLevel(4));
    expect(inspectProseContext(st).block).toEqual({ kind: "heading", level: 4 });

    st = applyCmd(st, setParagraphBlock());
    expect(inspectProseContext(st).block).toEqual({ kind: "paragraph" });

    // Select horizontal_rule node
    let hrPos = -1;
    st.doc.descendants((n, pos) => {
      if (n.type === emdeSchema.nodes.horizontal_rule) {
        hrPos = pos;
        return false;
      }
      return true;
    });
    expect(hrPos).toBeGreaterThan(0);
    st = st.apply(st.tr.setSelection(NodeSelection.create(st.doc, hrPos)));
    const hrCtx = inspectProseContext(st);
    expect(hrCtx.block).toEqual({ kind: "horizontal_rule", pos: hrPos });
    expect(hrCtx.canWrapBlock).toBe(false);
  });

  it("toggles blockquote and converts across bullet, ordered, and task lists atomically", () => {
    let st = makeState("第一项内容\n");
    const p = findTextPos(st, "第一项内容");
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, p.from + 1)));

    st = applyCmd(st, toggleBlockquote);
    expect(inspectProseContext(st).inBlockquote).toBe(true);
    st = applyCmd(st, toggleBlockquote);
    expect(inspectProseContext(st).inBlockquote).toBe(false);

    st = applyCmd(st, toggleListKind("bullet"));
    expect(inspectProseContext(st).listKind).toBe("bullet");

    st = applyCmd(st, toggleListKind("ordered"));
    expect(inspectProseContext(st).listKind).toBe("ordered");

    st = applyCmd(st, toggleListKind("task"));
    expect(inspectProseContext(st).listKind).toBe("task");
    expect(serializeDocToMarkdown(st.doc, { eol: "\n", trailingNewline: false })).toContain("- [ ] 第一项内容");

    // Clicking active task list again lifts cleanly back to paragraph
    st = applyCmd(st, toggleListKind("task"));
    expect(inspectProseContext(st).listKind).toBeNull();
  });

  it("moves table rows (guarding header row) and columns while preserving cursor cell, copies & formats table", () => {
    const tableMd = [
      "| 偏移 | 名称 | 读写 |",
      "| --- | --- | --- |",
      "| +0x00 | GATE_MS | RW |",
      "| +0x04 | DETECT | RO |",
      "| +0x08 | STATUS | RO |",
      "",
    ].join("\n");
    let st = makeState(tableMd);

    // Header row cannot move up or down
    const hdrPos = findTextPos(st, "名称");
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, hdrPos.from + 1)));
    let ctx = inspectProseContext(st);
    expect(ctx.block).toEqual({ kind: "table" });
    expect(ctx.canWrapBlock).toBe(false);
    expect(ctx.canInsertBlock).toBe(false);
    expect(ctx.canMoveRowUp).toBe(false);
    expect(ctx.canMoveRowDown).toBe(false);
    expect(ctx.canMoveColLeft).toBe(true);
    expect(ctx.canMoveColRight).toBe(true);

    // Row 1 ("GATE_MS") cannot move into header, CAN move down
    const r1Pos = findTextPos(st, "GATE_MS");
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, r1Pos.from + 1)));
    ctx = inspectProseContext(st);
    expect(ctx.canMoveRowUp).toBe(false);
    expect(ctx.canMoveRowDown).toBe(true);

    st = applyCmd(st, moveTableRow(1));
    const afterRowDown = serializeCurrentTableMarkdown(st)!;
    expect(afterRowDown.indexOf("DETECT")).toBeLessThan(afterRowDown.indexOf("GATE_MS"));
    // Cursor followed GATE_MS into row 2 so it can now move back up!
    expect(inspectProseContext(st).canMoveRowUp).toBe(true);

    // Move column 1 ("名称") right to column 2
    st = applyCmd(st, moveTableColumn(1));
    const afterColRight = serializeCurrentTableMarkdown(st)!;
    const headerLine = afterColRight.split("\n")[0];
    expect(headerLine.indexOf("读写")).toBeLessThan(headerLine.indexOf("名称"));

    // Format table normalizes cleanly without losing data
    st = applyCmd(st, formatCurrentTable);
    expect(serializeCurrentTableMarkdown(st)).toContain("GATE_MS");

    // Insert paragraph above and below from inside table cell inserts OUTSIDE the table
    st = applyCmd(st, insertParagraphRelative("before"));
    expect(st.doc.firstChild?.type).toBe(emdeSchema.nodes.paragraph);
    const inTableAgain = findTextPos(st, "STATUS");
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, inTableAgain.from + 1)));
    st = applyCmd(st, insertParagraphRelative("after"));
    expect(st.doc.lastChild?.type).toBe(emdeSchema.nodes.paragraph);
  });

  it("serializes range selection as Markdown, HTML, simplified HTML, and clears inline formatting", () => {
    let st = makeState("测试 **粗体** 与 `CNT_GATE` 以及 [链接](https://example.com) 文本\n");
    const start = findTextPos(st, "粗体").from;
    const end = findTextPos(st, "链接").to;
    st = st.apply(st.tr.setSelection(TextSelection.create(st.doc, start, end)));

    const md = serializeSelectionAsMarkdown(st);
    expect(md).toContain("**粗体**");
    expect(md).toContain("`CNT_GATE`");
    expect(md).toContain("[链接](https://example.com)");

    const rawHtml = serializeSelectionAsHtml(st, false);
    expect(rawHtml).toContain("<strong>粗体</strong>");
    expect(rawHtml).toContain('class="emde-inline-code"');

    const simpleHtml = serializeSelectionAsHtml(st, true);
    expect(simpleHtml).toContain("<strong>粗体</strong>");
    expect(simpleHtml).not.toContain("emde-inline-code");

    st = applyCmd(st, clearInlineFormatting);
    expect(serializeSelectionAsMarkdown(st)).toBe("粗体 与 CNT_GATE 以及 链接");
  });
});
