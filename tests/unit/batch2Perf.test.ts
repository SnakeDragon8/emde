// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { parseMarkdownToDoc } from "@/editor/markdownRoundtrip";
import { extractOutline } from "@/editor/pmMeta";
import { collectCLikePeerCode } from "@/codeblock/peerCode";
import { collectRangeLeafRects } from "@/editor/selectionOverlay";

describe("Batch 2 frontend performance invariants", () => {
  it("keeps OutlineItem IDs decoupled from document positions", () => {
    const a = parseMarkdownToDoc("# Intro\n\nHello\n\n## Details\n").doc;
    const b = parseMarkdownToDoc("Prepended paragraph text.\n\n# Intro\n\nHello\n\n## Details\n").doc;
    const oa = extractOutline(a);
    const ob = extractOutline(b);
    expect(oa.map((h) => h.id)).toEqual(["h-0", "h-1"]);
    expect(ob.map((h) => h.id)).toEqual(["h-0", "h-1"]);
    expect(ob[0].pos).toBeGreaterThan(oa[0].pos);
  });

  it("caches C-like peer code collection on immutable ProseMirror docs", () => {
    const md = [
      "```c",
      "#define FOO 1",
      "```",
      "",
      "```mermaid",
      "graph TD; A-->B;",
      "```",
      "",
      "```c",
      "typedef struct { int x; } Bar_t;",
      "```",
    ].join("\n");
    const { doc } = parseMarkdownToDoc(md);
    const positions: number[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name === "code_block" && node.attrs.language === "c") {
        positions.push(pos);
      }
      return !node.isTextblock;
    });
    expect(positions.length).toBe(2);
    const spy = vi.spyOn(doc, "descendants");
    const first = collectCLikePeerCode(doc, positions[0]);
    const second = collectCLikePeerCode(doc, positions[1]);
    expect(first).toContain("Bar_t");
    expect(first).not.toContain("FOO");
    expect(second).toContain("FOO");
    expect(second).not.toContain("Bar_t");
    // Second lookup on the same immutable doc must hit the WeakMap without re-walking descendants
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("collectRangeLeafRects halts past range.endContainer instead of walking trailing paragraphs", () => {
    const container = document.createElement("div");
    container.className = "ProseMirror";
    for (let i = 0; i < 200; i++) {
      const p = document.createElement("p");
      p.textContent = `Paragraph ${i} content`;
      container.appendChild(p);
    }
    document.body.appendChild(container);

    const p0Text = container.children[0].firstChild as Text;
    const p1Text = container.children[1].firstChild as Text;
    const range = document.createRange();
    range.setStart(p0Text, 0);
    range.setEnd(p1Text, 5);

    // Mock Range.prototype.getClientRects in jsdom so rect collection is exercised
    const origGetClientRects = Range.prototype.getClientRects;
    const intersectsSpy = vi.spyOn(range, "intersectsNode").mockImplementation((node) => {
      return node === p0Text || node === p1Text;
    });
    Range.prototype.getClientRects = () =>
      [{ left: 0, right: 40, top: 0, bottom: 16, width: 40, height: 16, x: 0, y: 0, toJSON: () => ({}) }] as unknown as DOMRectList;

    try {
      const atoms = new Set<HTMLElement>();
      const rects = collectRangeLeafRects(container, range, atoms);
      expect(rects.length).toBe(2);
      // Must stop right after paragraph 1 — never inspect paragraphs 2..199!
      expect(intersectsSpy.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      Range.prototype.getClientRects = origGetClientRects;
      intersectsSpy.mockRestore();
      container.remove();
    }
  });
});
