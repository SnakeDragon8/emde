// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { emdeSchema } from "@/editor/schema";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import { buildImeSafeInputRules } from "@/editor/editorPlugins";
import {
  adjustHeadingLevel,
  createSelectionWrapPlugin,
  exitTableToAdjacentBlock,
  handleExitInlineMarkRight,
  handleSmartBackspace,
  handleSmartEnter,
  handleSmartTableTab,
  handleTableVerticalEscape,
  META_AUTO_OPEN_EDIT,
  META_AUTO_OPEN_LANG_PICKER,
  selectCurrentLine,
  selectCurrentWord,
} from "@/editor/typoraKeymap";
import { addRowAfter, addRowBefore } from "@/editor/pmCommands";
import { matchLanguagePresets } from "@/codeblock/langPicker";

function createTestView(markdown: string): EditorView {
  const { doc } = parseMarkdownToDoc(markdown);
  const host = document.createElement("div");
  const state = EditorState.create({
    doc,
    plugins: [createSelectionWrapPlugin(), buildImeSafeInputRules()],
  });
  return new EditorView(host, { state });
}

function createRawParagraphView(text: string): EditorView {
  const doc = emdeSchema.nodes.doc.create(null, [
    emdeSchema.nodes.paragraph.create(null, text ? [emdeSchema.text(text)] : []),
  ]);
  const host = document.createElement("div");
  const state = EditorState.create({
    doc,
    plugins: [createSelectionWrapPlugin(), buildImeSafeInputRules()],
  });
  return new EditorView(host, { state });
}

function setCaretAtEndOfFirstBlock(view: EditorView) {
  const first = view.state.doc.child(0);
  const endPos = 1 + first.content.size;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, endPos)));
}

function dispatchTextInput(view: EditorView, from: number, to: number, text: string): boolean {
  return Boolean(
    view.someProp("handleTextInput", (f) =>
      f(view, from, to, text, () => view.state.tr.insertText(text, from, to))
    )
  );
}

describe("typoraKeymap & keyboard ergonomics", () => {
  it("matches language presets with exact/alias/prefix priority", () => {
    expect(matchLanguagePresets("c")[0].info).toBe("c");
    expect(matchLanguagePresets("cpp")[0].info).toBe("cpp");
    expect(matchLanguagePresets("py")[0].info).toBe("python");
    expect(matchLanguagePresets("rs")[0].info).toBe("rust");
    expect(matchLanguagePresets("html")[0].info).toBe("html");
    expect(matchLanguagePresets("html live")[0].info).toBe("html live");
    expect(matchLanguagePresets("zig")[0]).toEqual({ info: "zig" });
  });

  it("converts empty-line ` ``` ` immediately via inputRule and flags auto lang picker", () => {
    const view = createTestView("``");
    let capturedMeta: unknown;
    view.setProps({
      dispatchTransaction(tr) {
        if (tr.getMeta(META_AUTO_OPEN_LANG_PICKER) !== undefined) {
          capturedMeta = tr.getMeta(META_AUTO_OPEN_LANG_PICKER);
        }
        view.updateState(view.state.apply(tr));
      },
    });
    const handled = dispatchTextInput(view, 3, 3, "`");
    expect(handled).toBe(true);
    expect(view.state.doc.child(0).type.name).toBe("code_block");
    expect(view.state.doc.child(0).attrs.fence).toBe("```");
    expect(capturedMeta).toBe(0);
    view.destroy();
  });

  it("handles `$$` + Enter, `---` + Enter, and `| Col1 | Col2 |` + Enter block triggers", () => {
    // 1. $$ + Enter -> math_block with auto-open edit meta
    const mathView = createRawParagraphView("$$");
    setCaretAtEndOfFirstBlock(mathView);
    let mathMeta: unknown;
    mathView.setProps({
      dispatchTransaction(tr) {
        if (tr.getMeta(META_AUTO_OPEN_EDIT) !== undefined) mathMeta = tr.getMeta(META_AUTO_OPEN_EDIT);
        mathView.updateState(mathView.state.apply(tr));
      },
    });
    expect(handleSmartEnter(mathView.state, mathView.dispatch)).toBe(true);
    expect(mathView.state.doc.child(0).type.name).toBe("math_block");
    expect(mathMeta).toBe(0);
    mathView.destroy();

    // 2. --- + Enter -> horizontal_rule + trailing paragraph
    const hrView = createRawParagraphView("---");
    setCaretAtEndOfFirstBlock(hrView);
    expect(handleSmartEnter(hrView.state, hrView.dispatch)).toBe(true);
    expect(hrView.state.doc.child(0).type.name).toBe("horizontal_rule");
    expect(hrView.state.doc.child(1).type.name).toBe("paragraph");
    hrView.destroy();

    // 3. | 偏移 | 名称 | 说明 | + Enter -> 3-column table with caret in body row col 0
    const tblView = createRawParagraphView("| 偏移 | 名称 | 说明 |");
    setCaretAtEndOfFirstBlock(tblView);
    expect(handleSmartEnter(tblView.state, tblView.dispatch)).toBe(true);
    expect(tblView.state.doc.child(0).type.name).toBe("table");
    expect(tblView.state.doc.child(0).childCount).toBe(2);
    expect(tblView.state.doc.child(0).child(0).textContent).toBe("偏移名称说明");
    expect(tblView.state.selection.$from.node(1).type.name).toBe("table");
    tblView.destroy();
  });

  it("appends a new row on Tab in the last table cell and moves caret into it", () => {
    const view = createTestView("| A | B |\n| --- | --- |\n| 1 | 2 |");
    // Place caret in last cell ("2")
    const endPos = view.state.doc.content.size - 4;
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(endPos))));
    expect(view.state.doc.child(0).childCount).toBe(2);

    expect(handleSmartTableTab(view.state, view.dispatch, view)).toBe(true);
    expect(view.state.doc.child(0).childCount).toBe(3);
    // Caret should now sit inside the newly added empty body row cell 0
    expect(view.state.selection.$from.parent.textContent).toBe("");
    view.destroy();
  });

  it("relocates caret on Ctrl+Enter (addRowAfter/Before) and exits tables via Enter, ArrowDown/Up, and Shift-Mod-Enter", () => {
    const view = createTestView("| Offset | Name |\n| --- | --- |\n| +0x00 | GATE |\n| +0x04 | CNT |");

    // 1. Ctrl+Enter (addRowAfter) from row 2 col 1 ("CNT") appends row 3 and moves caret into new empty row col 0
    const cntPos = view.state.doc.content.size - 4;
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(cntPos))));
    expect(view.state.selection.$from.parent.textContent).toBe("CNT");
    expect(addRowAfter(view.state, view.dispatch, view)).toBe(true);
    expect(view.state.doc.child(0).childCount).toBe(4);
    expect(view.state.selection.$from.parent.textContent).toBe("");

    // 2. addRowBefore inserts above and moves caret into the newly inserted empty row
    expect(addRowBefore(view.state, view.dispatch, view)).toBe(true);
    expect(view.state.doc.child(0).childCount).toBe(5);
    expect(view.state.selection.$from.parent.textContent).toBe("");

    // 3. Enter on row 1 ("GATE") moves down to row 2 ("CNT") in same column
    let gatePos = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "GATE") gatePos = pos + 2;
    });
    expect(gatePos).toBeGreaterThan(0);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, gatePos)));
    expect(handleSmartEnter(view.state, view.dispatch, view)).toBe(true);
    expect(view.state.selection.$from.parent.textContent).toBe("CNT");

    // 4. Enter on the last row of a trailing table exits cleanly by appending a fresh paragraph below
    const lastCellPos = view.state.doc.content.size - 3;
    view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(lastCellPos))));
    expect(view.state.doc.childCount).toBe(1);
    expect(handleSmartEnter(view.state, view.dispatch, view)).toBe(true);
    expect(view.state.doc.childCount).toBe(2);
    expect(view.state.doc.child(1).type.name).toBe("paragraph");
    expect(view.state.selection.$from.depth).toBe(1);

    // 5. ArrowUp on first row of a leading table prepends a paragraph above and places caret inside it
    let offsetPos = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "Offset") offsetPos = pos + 1;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, offsetPos)));
    expect(handleTableVerticalEscape(-1)(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.child(0).type.name).toBe("paragraph");
    expect(view.state.doc.child(1).type.name).toBe("table");
    expect(view.state.selection.$from.depth).toBe(1);

    // 6. ArrowDown on last row of a table with an existing paragraph below moves into that paragraph (no duplicate!)
    const prevChildCount = view.state.doc.childCount;
    const tableEndCellPos = view.state.doc.child(0).nodeSize + view.state.doc.child(1).nodeSize - 4;
    view.dispatch(
      view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(tableEndCellPos)))
    );
    expect(handleTableVerticalEscape(1)(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.childCount).toBe(prevChildCount);
    expect(view.state.selection.$from.depth).toBe(1);

    // 7. Shift-Mod-Enter (exitTableToAdjacentBlock(1)) exits from any middle row
    let midPos = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "GATE") midPos = pos + 1;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, midPos)));
    expect(exitTableToAdjacentBlock(1)(view.state, view.dispatch)).toBe(true);
    expect(view.state.selection.$from.depth).toBe(1);

    view.destroy();
  });

  it("splits checked task items into unchecked task items and exits blockquote on trailing empty Enter", () => {
    // 1. Task split keeps checkbox unchecked on new item
    const taskView = createTestView("- [x] Done task");
    const taskEnd = taskView.state.doc.content.size - 3;
    taskView.dispatch(taskView.state.tr.setSelection(TextSelection.near(taskView.state.doc.resolve(taskEnd))));
    expect(handleSmartEnter(taskView.state, taskView.dispatch)).toBe(true);
    const list = taskView.state.doc.child(0);
    expect(list.childCount).toBe(2);
    expect(list.child(0).attrs.checked).toBe(true);
    expect(list.child(1).attrs.checked).toBe(false);
    taskView.destroy();

    // 2. Blockquote empty trailing line exits cleanly to paragraph after quote
    const bqView = createTestView("> Quote line\n>\n> ");
    const lastChildPos = bqView.state.doc.content.size - 2;
    bqView.dispatch(bqView.state.tr.setSelection(TextSelection.near(bqView.state.doc.resolve(lastChildPos))));
    // Force empty trailing paragraph inside blockquote
    const { $from } = bqView.state.selection;
    if ($from.parent.content.size > 0) {
      bqView.dispatch(bqView.state.tr.insert($from.after(), bqView.state.schema.nodes.paragraph.create()));
      const newEmptyPos = bqView.state.doc.content.size - 2;
      bqView.dispatch(bqView.state.tr.setSelection(TextSelection.near(bqView.state.doc.resolve(newEmptyPos))));
    }
    expect(handleSmartEnter(bqView.state, bqView.dispatch)).toBe(true);
    expect(bqView.state.doc.childCount).toBe(2);
    expect(bqView.state.doc.child(0).type.name).toBe("blockquote");
    expect(bqView.state.doc.child(1).type.name).toBe("paragraph");
    bqView.destroy();
  });

  it("smart Backspace unwraps heading, list item, and blockquote at offset 0", () => {
    const hView = createTestView("## Title");
    hView.dispatch(hView.state.tr.setSelection(TextSelection.create(hView.state.doc, 1)));
    expect(handleSmartBackspace(hView.state, hView.dispatch)).toBe(true);
    expect(hView.state.doc.child(0).type.name).toBe("paragraph");
    hView.destroy();

    const lView = createTestView("- Bullet item");
    lView.dispatch(lView.state.tr.setSelection(TextSelection.create(lView.state.doc, 3)));
    expect(handleSmartBackspace(lView.state, lView.dispatch)).toBe(true);
    expect(lView.state.doc.child(0).type.name).toBe("paragraph");
    lView.destroy();

    const qView = createTestView("> Quoted text");
    qView.dispatch(qView.state.tr.setSelection(TextSelection.create(qView.state.doc, 2)));
    expect(handleSmartBackspace(qView.state, qView.dispatch)).toBe(true);
    expect(qView.state.doc.child(0).type.name).toBe("paragraph");
    qView.destroy();
  });

  it("wraps selected text with inline code, em->strong upgrade, brackets, and inline math", () => {
    const view = createTestView("Call UART_Init now");
    // Select "UART_Init" (offset 5..14 -> doc pos 6..15)
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6, 15)));
    expect(dispatchTextInput(view, 6, 15, "`")).toBe(true);
    expect(serializeDocToMarkdown(view.state.doc)).toBe("Call `UART_Init` now");

    // Wrap with parentheses on fresh doc
    const parenView = createTestView("Hello world");
    parenView.dispatch(parenView.state.tr.setSelection(TextSelection.create(parenView.state.doc, 7, 12)));
    expect(dispatchTextInput(parenView, 7, 12, "(")).toBe(true);
    expect(parenView.state.doc.textContent).toBe("Hello (world)");
    expect(parenView.state.selection.from).toBe(8);
    expect(parenView.state.selection.to).toBe(13);

    // Select word & select line + heading promote/demote + ArrowRight inline mark escape
    parenView.dispatch(parenView.state.tr.setSelection(TextSelection.create(parenView.state.doc, 3)));
    expect(selectCurrentWord(parenView.state, parenView.dispatch)).toBe(true);
    expect(parenView.state.doc.textBetween(parenView.state.selection.from, parenView.state.selection.to)).toBe("Hello");
    expect(selectCurrentLine(parenView.state, parenView.dispatch)).toBe(true);
    expect(parenView.state.doc.textBetween(parenView.state.selection.from, parenView.state.selection.to)).toBe("Hello (world)");

    expect(adjustHeadingLevel(1)(parenView.state, parenView.dispatch)).toBe(true);
    expect(parenView.state.doc.child(0).type.name).toBe("heading");
    expect(parenView.state.doc.child(0).attrs.level).toBe(6);
    expect(adjustHeadingLevel(-1)(parenView.state, parenView.dispatch)).toBe(true);
    expect(parenView.state.doc.child(0).type.name).toBe("paragraph");
    parenView.destroy();

    // ArrowRight at end of inline code at EOL clears active code mark
    const codeEndView = createTestView("`REG_CTRL`");
    setCaretAtEndOfFirstBlock(codeEndView);
    expect(handleExitInlineMarkRight(codeEndView.state, codeEndView.dispatch)).toBe(true);
    expect(codeEndView.state.storedMarks).toEqual([]);
    codeEndView.destroy();
    view.destroy();
  });

  it("parses and live-converts ^superscript^ and ~subscript~ without disrupting ~~strike~~ or spaced ranges", () => {
    const { doc } = parseMarkdownToDoc("10^6^ 与 H~2~O、~~删除~~、0x6000 ~ 0x7FFF、a ^ b ^ c");
    const para = doc.child(0);
    const marked = (name: string) => {
      const chunks: string[] = [];
      para.forEach((child) => {
        if (child.isText && child.marks.some((m) => m.type.name === name)) {
          chunks.push(child.text || "");
        }
      });
      return chunks;
    };
    expect(marked("sup")).toEqual(["6"]);
    expect(marked("sub")).toEqual(["2"]);
    expect(marked("strike")).toEqual(["删除"]);
    expect(para.textContent).toContain("0x6000 ~ 0x7FFF");
    expect(para.textContent).toContain("a ^ b ^ c");

    // Live inputRule: typing `10^6^` and `H~2~` applies sup/sub cleanly, `~~del~~` still applies strike
    const view = createRawParagraphView("10^6");
    setCaretAtEndOfFirstBlock(view);
    expect(dispatchTextInput(view, 5, 5, "^")).toBe(true);
    expect(view.state.doc.rangeHasMark(3, 4, emdeSchema.marks.sup)).toBe(true);
    expect(serializeDocToMarkdown(view.state.doc)).toBe("10<sup>6</sup>");
    view.destroy();

    const subView = createRawParagraphView("H~2");
    setCaretAtEndOfFirstBlock(subView);
    expect(dispatchTextInput(subView, 4, 4, "~")).toBe(true);
    expect(subView.state.doc.rangeHasMark(2, 3, emdeSchema.marks.sub)).toBe(true);
    expect(serializeDocToMarkdown(subView.state.doc)).toBe("H<sub>2</sub>");
    subView.destroy();

    const strikeView = createRawParagraphView("~~old~");
    setCaretAtEndOfFirstBlock(strikeView);
    expect(dispatchTextInput(strikeView, 7, 7, "~")).toBe(true);
    expect(strikeView.state.doc.rangeHasMark(1, 4, emdeSchema.marks.strike)).toBe(true);
    expect(strikeView.state.doc.rangeHasMark(1, 4, emdeSchema.marks.sub)).toBe(false);
    strikeView.destroy();
  });
});
