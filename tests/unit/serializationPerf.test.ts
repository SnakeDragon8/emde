import { it, expect } from "vitest";
import { EditorState } from "prosemirror-state";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import { createSearchPlugin, extractOutline, pmSearchKey } from "@/editor/editorPlugins";

it("keeps 2500 untouched blocks byte-exact through 100 edits", () => {
  const input = "# Start\n\n" + Array.from({length: 2500}, (_,i) =>
    "段落 " + i + " __strong__ and `code`").join("\n\n") + "\n";
  const { doc, ctx } = parseMarkdownToDoc(input);
  let state = EditorState.create({doc});
  let ms = 0;
  let result = "";
  for (let i = 0; i < 100; i++) {
    state = state.apply(state.tr.insertText("x", 1));
    const start = performance.now();
    result = serializeDocToMarkdown(state.doc, ctx);
    ms += performance.now() - start;
    if (i % 10 === 0) expect(result).toBe(input.replace("Start", "x".repeat(i + 1) + "Start"));
  }
  expect(result).toBe(input.replace("Start", "x".repeat(100) + "Start"));
  console.info("100 serializations (ms)", ms.toFixed(2));
});

it("keeps positions and raw siblings in sync across 100 edits above 500 headings", () => {
  const input = "# Start\n\n" + Array.from({ length: 2500 }, (_, i) =>
    i % 5 ? "段落 __strong__ and `code` " + i : "## Heading " + i
  ).join("\n\n");
  const { doc, ctx } = parseMarkdownToDoc(input);
  const original = extractOutline(doc);
  let state = EditorState.create({ doc });
  let markdown = "";
  let outline = original;
  const start = performance.now();
  for (let i = 0; i < 100; i++) {
    state = state.apply(state.tr.insertText("x", 1));
    markdown = serializeDocToMarkdown(state.doc, ctx);
    outline = extractOutline(state.doc);
  }
  console.info("100 editor transactions with serialization and outline (ms)", performance.now() - start);
  expect(markdown).toBe(input.replace("Start", "x".repeat(100) + "Start"));
  expect(outline).toHaveLength(501);
  expect(outline.slice(1).map(h => h.pos)).toEqual(original.slice(1).map(h => h.pos + 100));
  expect(serializeDocToMarkdown(doc, ctx)).toBe(input);
});

it("reuses matches only while navigating the same search and unchanged document", () => {
  const { doc } = parseMarkdownToDoc("word word");
  let state = EditorState.create({ doc, plugins: [createSearchPlugin()] });
  const search = (activeIndex: number) => {
    state = state.apply(state.tr.setMeta(pmSearchKey, { query: "word", activeIndex }));
    return pmSearchKey.getState(state)!;
  };
  const initial = search(0);
  expect(search(1).matches).toBe(initial.matches);
  state = state.apply(state.tr.insertText("word ", 1));
  const changed = search(2);
  expect(changed.matches).toHaveLength(3);
  expect(changed.activeIndex).toBe(2);
});
