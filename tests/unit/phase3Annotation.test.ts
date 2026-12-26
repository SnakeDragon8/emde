import { describe, expect, it } from "vitest";
import { parseImageFragment, parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import { clampAnnCoord, nextAnnotationId, nextCalloutNumber } from "@/viewer";

describe("Phase 3.3 Layered Annotation frontend contracts", () => {
  it("round-trips #emde-ann= standalone image blocks cleanly through diagram_embed", () => {
    const md = "![STM32 硬件拓扑](../.emde/annotations/foc_topology.annotated.png#emde-ann=foc_topology.emde.ann.json)";
    const route = parseImageFragment("../.emde/annotations/foc_topology.annotated.png#emde-ann=foc_topology.emde.ann.json");
    expect(route.kind).toBe("annotation");
    if (route.kind === "annotation") {
      expect(route.annFile).toBe("foc_topology.emde.ann.json");
    }

    const { doc, ctx } = parseMarkdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("diagram_embed");
    expect(doc.firstChild?.attrs.emdeFile).toBe("foc_topology.emde.ann.json");

    const serialized = serializeDocToMarkdown(doc, ctx);
    expect(serialized.trim()).toBe(md);
  });

  it("clamps normalized 0..1000 coordinates and generates monotonic annotation IDs", () => {
    expect(clampAnnCoord(-12.4)).toBe(0);
    expect(clampAnnCoord(1234.56)).toBe(1000);
    expect(clampAnnCoord(345.67)).toBe(345.7);

    const items = [
      { id: "a1", type: "box" as const, color: "#e5484d", label: "L1", rect: [10, 10, 50, 50] as [number, number, number, number] },
      { id: "a3", type: "callout" as const, color: "#2563eb", label: "C1", point: [200, 200] as [number, number], number: 2 },
    ];
    expect(nextAnnotationId(items)).toBe("a4");
    expect(nextCalloutNumber(items)).toBe(3);
  });
});
