import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

const OPEN_TO_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  '"': '"',
  "'": "'",
};

const CLOSING_BRACKETS = new Set([")", "]", "}"]);
const AUTO_CLOSE_AFTER_RE = /^$|[\s)\]},;:]/;
const QUOTE_PREV_BLOCK_RE = /[A-Za-z0-9_\\]/;

/**
 * Lightweight, IME-safe auto-closing brackets & quotes extension for CodeMirror 6:
 * - Wraps active selection on `(`, `[`, `{`, `"`, `'`
 * - Auto-closes pairs when followed by whitespace / closing delimiters / EOL
 * - Skips over matching closing bracket or quote instead of duplicating
 * - Paired Backspace deletes empty `()` / `[]` / `{}` / `""` / `''` in one stroke
 * - Smart Enter between `{|}`, `[|]`, `(|)` indents an inner line cleanly
 */
export function createCloseBracketsExtension(): Extension {
  const inputHandler = EditorView.inputHandler.of((view, from, to, text) => {
    if (view.composing || text.length !== 1) return false;

    const closeForOpen = OPEN_TO_CLOSE[text];
    if (from !== to) {
      if (!closeForOpen) return false;
      const selected = view.state.doc.sliceString(from, to);
      view.dispatch({
        changes: { from, to, insert: `${text}${selected}${closeForOpen}` },
        selection: { anchor: from + 1, head: to + 1 },
        userEvent: "input.type",
      });
      return true;
    }

    const doc = view.state.doc;
    const prevChar = from > 0 ? doc.sliceString(from - 1, from) : "";
    const nextChar = from < doc.length ? doc.sliceString(from, from + 1) : "";

    // 1. Skip over an existing matching closing bracket or quote
    if (CLOSING_BRACKETS.has(text) && nextChar === text) {
      view.dispatch({
        selection: { anchor: from + 1 },
        userEvent: "select",
      });
      return true;
    }
    if ((text === '"' || text === "'") && nextChar === text && prevChar !== "\\") {
      view.dispatch({
        selection: { anchor: from + 1 },
        userEvent: "select",
      });
      return true;
    }

    // 2. Auto-pair opening delimiter
    if (!closeForOpen) return false;
    if (prevChar === "\\") return false;
    if ((text === '"' || text === "'") && QUOTE_PREV_BLOCK_RE.test(prevChar)) {
      return false;
    }
    if (!AUTO_CLOSE_AFTER_RE.test(nextChar)) {
      return false;
    }

    view.dispatch({
      changes: { from, to, insert: `${text}${closeForOpen}` },
      selection: { anchor: from + 1 },
      userEvent: "input.type",
    });
    return true;
  });

  const pairKeys = Prec.high(
    keymap.of([
      {
        key: "Backspace",
        run(view) {
          if (view.composing) return false;
          const sel = view.state.selection.main;
          if (!sel.empty || sel.from === 0 || sel.from >= view.state.doc.length) {
            return false;
          }
          const prev = view.state.doc.sliceString(sel.from - 1, sel.from);
          const next = view.state.doc.sliceString(sel.from, sel.from + 1);
          if (OPEN_TO_CLOSE[prev] !== next) return false;
          view.dispatch({
            changes: { from: sel.from - 1, to: sel.from + 1, insert: "" },
            selection: { anchor: sel.from - 1 },
            userEvent: "delete.backward",
          });
          return true;
        },
      },
      {
        key: "Enter",
        run(view) {
          if (view.composing) return false;
          const sel = view.state.selection.main;
          if (!sel.empty || sel.from === 0 || sel.from >= view.state.doc.length) {
            return false;
          }
          const prev = view.state.doc.sliceString(sel.from - 1, sel.from);
          const next = view.state.doc.sliceString(sel.from, sel.from + 1);
          if (
            !(
              (prev === "{" && next === "}") ||
              (prev === "[" && next === "]") ||
              (prev === "(" && next === ")")
            )
          ) {
            return false;
          }
          const line = view.state.doc.lineAt(sel.from);
          const baseIndent = line.text.match(/^[\t ]*/)?.[0] ?? "";
          const innerIndent = `${baseIndent}    `;
          const insert = `\n${innerIndent}\n${baseIndent}`;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert },
            selection: { anchor: sel.from + 1 + innerIndent.length },
            scrollIntoView: true,
            userEvent: "input",
          });
          return true;
        },
      },
    ])
  );

  return [inputHandler, pairKeys];
}
