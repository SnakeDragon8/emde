// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createCloseBracketsExtension } from "@/codeblock/closeBrackets";

function createCm(doc = "", anchor = 0, head = anchor): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [createCloseBracketsExtension()],
    }),
  });
}

function typeChar(view: EditorView, ch: string) {
  const { from, to } = view.state.selection.main;
  const handlers = view.state.facet(EditorView.inputHandler);
  for (const h of handlers) {
    if (
      h(view, from, to, ch, () =>
        view.state.update({
          changes: { from, to, insert: ch },
          selection: { anchor: from + ch.length },
        })
      )
    ) {
      return true;
    }
  }
  view.dispatch({
    changes: { from, to, insert: ch },
    selection: { anchor: from + ch.length },
  });
  return false;
}

describe("CodeMirror 6 closeBrackets extension", () => {
  it("auto-closes brackets & quotes, skips matching closer, and wraps active selection", () => {
    const view = createCm("foo", 3);
    expect(typeChar(view, "(")).toBe(true);
    expect(view.state.doc.toString()).toBe("foo()");
    expect(view.state.selection.main.head).toBe(4);

    // Typing matching ')' skips over instead of duplicating
    expect(typeChar(view, ")")).toBe(true);
    expect(view.state.doc.toString()).toBe("foo()");
    expect(view.state.selection.main.head).toBe(5);

    // Wrapping selection with quotes
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(typeChar(view, '"')).toBe(true);
    expect(view.state.doc.toString()).toBe('"foo"()');
    expect(view.state.selection.main.from).toBe(1);
    expect(view.state.selection.main.to).toBe(4);
    view.destroy();
  });

  it("does not auto-close apostrophes inside words", () => {
    const view = createCm("don", 3);
    expect(typeChar(view, "'")).toBe(false);
    expect(view.state.doc.toString()).toBe("don'");
    view.destroy();
  });
});
