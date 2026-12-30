import { describe, expect, it } from "vitest";
import { parseImageFragment, parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import { clampAnnCoord, nextAnnotationId, nextCalloutNumber } from "@/viewer";
import {
  computeAnnotationLayouts,
  findCollidingAnnotationIds,
  rectsOverlap,
} from "@/viewer/annotation/annotationLayout";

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

  it("separates adjacent schematic annotation pills without overlap and hides colliding labels on focus", () => {
    const items = [
      { id: "a1", type: "box" as const, color: "#2563eb", label: "① 电源 VDD", rect: [85, 390, 155, 480] as [number, number, number, number] },
      { id: "a2", type: "box" as const, color: "#4f46e5", label: "② 导线节点", rect: [160, 390, 198, 720] as [number, number, number, number] },
      { id: "a3", type: "box" as const, color: "#059669", label: "③ 电阻符号", rect: [202, 395, 335, 470] as [number, number, number, number] },
      { id: "a4", type: "callout" as const, color: "#e5484d", label: "冲突点", point: [175, 500] as [number, number], number: 4 },
      { id: "a5", type: "box" as const, color: "#d97706", label: "⑤ 远处模块", rect: [720, 200, 880, 420] as [number, number, number, number] },
    ];

    const layout = computeAnnotationLayouts(items, 840, 460);
    const l1 = layout.labels.get("a1")!;
    const l2 = layout.labels.get("a2")!;
    const l3 = layout.labels.get("a3")!;
    expect(rectsOverlap(l1.rect, l2.rect)).toBe(false);
    expect(rectsOverlap(l2.rect, l3.rect)).toBe(false);
    expect(rectsOverlap(l1.rect, l3.rect)).toBe(false);

    // Focusing a2 hides a4 whose callout sits inside a2's box, while keeping distant a5 visible
    const hidden = findCollidingAnnotationIds("a2", layout);
    expect(hidden.has("a4")).toBe(true);
    expect(hidden.has("a5")).toBe(false);
  });
});
