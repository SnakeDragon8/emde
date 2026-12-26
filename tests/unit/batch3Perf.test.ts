// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import { clearMarkdownFenceCache, syncMarkdownFences } from "@/codeblock/markdownFences";
import { createTreeSitterExtension, getSyntaxTokenAt, setTsSpansEffect } from "@/codeblock/treeSitterPlugin";
import { bridge } from "@/services/bridge";

describe("Batch 3 architecture performance invariants", () => {
  beforeEach(() => {
    clearMarkdownFenceCache();
  });

  it("F1: parseMarkdownToDoc avoids eager serialization and preserves rawSource on roundtrip", () => {
    const md = [
      "# Heading   ",
      "",
      "* item one",
      "* item two",
      "",
      "```c",
      "int main(void) { return 0; }",
      "```",
      "",
    ].join("\n");

    const { doc, ctx } = parseMarkdownToDoc(md);
    expect(ctx.rawOrigins).toBeDefined();
    expect(ctx.rawOrigins!.size).toBeGreaterThanOrEqual(3);
    // Zero parse-time hash / serialization work: rawHash remains lazily undefined!
    for (const entry of ctx.rawOrigins!.values()) {
      expect(entry.origNode).toBeDefined();
      expect(entry.rawHash).toBeUndefined();
    }

    // Untouched roundtrip preserves exact original markdown bytes (including `*` bullets & trailing spaces)
    expect(serializeDocToMarkdown(doc, ctx)).toBe(md);
  });

  it("F4: syncMarkdownFences caches spans by fence content and avoids Rust IPC when prose above shifts byte offsets", async () => {
    const spy = vi.spyOn(bridge, "highlightMarkdownFences").mockImplementation(async (fences) => {
      // Emit a simple token covering the first 3 bytes (`int`) of each requested fence
      return fences.map((f) => ({
        startByte: f.byteOffset,
        endByte: f.byteOffset + 3,
        kind: "type",
      }));
    });

    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const initialDoc = [
      "# Title",
      "",
      "```c",
      "int alpha = 1;",
      "```",
      "",
      "```c",
      "int beta = 2;",
      "```",
    ].join("\n");

    const view = new EditorView({
      state: EditorState.create({
        doc: initialDoc,
        extensions: [createTreeSitterExtension("markdown")],
      }),
      parent,
    });

    try {
      await syncMarkdownFences(view, () => true);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].length).toBe(2);

      const alphaPosBefore = initialDoc.indexOf("int alpha");
      const betaPosBefore = initialDoc.indexOf("int beta");
      expect(getSyntaxTokenAt(view.state, alphaPosBefore)?.kind).toBe("type");
      expect(getSyntaxTokenAt(view.state, betaPosBefore)?.kind).toBe("type");

      // Prepend multi-byte UTF-8 prose above both fences -> shifts both byteOffsets AND UTF-16 positions
      const prefix = "新增一段中文说明，偏移量整体后移！\n\n";
      view.dispatch({
        changes: { from: 0, to: 0, insert: prefix },
      });

      await syncMarkdownFences(view, () => true);
      // Both fences are already cached by content: ZERO additional Rust IPC calls!
      expect(spy).toHaveBeenCalledTimes(1);

      const nextDoc = view.state.doc.toString();
      const alphaPosAfter = nextDoc.indexOf("int alpha");
      const betaPosAfter = nextDoc.indexOf("int beta");
      expect(alphaPosAfter).toBe(alphaPosBefore + prefix.length);
      expect(getSyntaxTokenAt(view.state, alphaPosAfter)?.kind).toBe("type");
      expect(getSyntaxTokenAt(view.state, betaPosAfter)?.kind).toBe("type");

      // Edit ONLY the first fence -> only 1 fence sent to Rust, second stays cached!
      const alphaValPos = nextDoc.indexOf("1;");
      view.dispatch({
        changes: { from: alphaValPos, to: alphaValPos + 1, insert: "42" },
      });
      await syncMarkdownFences(view, () => true);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[1][0].length).toBe(1);
      expect(spy.mock.calls[1][0][0].code).toContain("42");
    } finally {
      view.destroy();
      parent.remove();
      spy.mockRestore();
    }
  });

  it("F4: tsStateField maps tokens cleanly on doc edit while keeping visible-range decorations", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc: "uint32_t x = 1;\nuint32_t y = 2;\n",
        extensions: [createTreeSitterExtension("markdown")],
      }),
      parent,
    });
    try {
      view.dispatch({
        effects: setTsSpansEffect.of([
          { startByte: 0, endByte: 8, kind: "type" },
          { startByte: 16, endByte: 24, kind: "type" },
        ]),
      });
      expect(getSyntaxTokenAt(view.state, 2)?.kind).toBe("type");
      expect(getSyntaxTokenAt(view.state, 18)?.kind).toBe("type");

      // Edit on line 2: line 1 token copies without change, line 2 shifts cleanly
      view.dispatch({
        changes: { from: 16, to: 16, insert: "  " },
      });
      expect(getSyntaxTokenAt(view.state, 2)?.kind).toBe("type");
      expect(getSyntaxTokenAt(view.state, 20)?.kind).toBe("type");
    } finally {
      view.destroy();
      parent.remove();
    }
  });
});
