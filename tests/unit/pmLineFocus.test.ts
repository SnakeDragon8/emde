import { describe, expect, it } from "vitest";
import { getNodeLineRange, parseMarkdownToDoc } from "@/editor/markdownRoundtrip";
import { findWholeWordRanges, resolveDocPosForLine } from "@/editor/pmLineFocus";

describe("pmLineFocus & exact AST source line ranges", () => {
  const sampleDoc = [
    "---", // 1
    "title: Register Spec", // 2
    "version: 1.0", // 3
    "---", // 4
    "", // 5
    "", // 6 (extra blank line that breaks naive +2 estimation)
    "# 1. Overview `CNT_GATE_MS`", // 7
    "Tight paragraph immediately after heading with `CNT_DETECT`.", // 8 (no blank line!)
    "", // 9
    "", // 10
    "## 2. Register Table", // 11
    "| Offset | Name | Mode |", // 12
    "| --- | --- | --- |", // 13
    "| +0x00 | `CNT_GATE_MS` | R/W |", // 14
    "| +0x04 | `CNT_DETECT` | RO |", // 15
    "| +0x08 | `CNT_STATUS` | RO |", // 16
    "", // 17
    "- Outer bullet:", // 18
    "  - Write `0`: clear `CNT_DETECT` and `CNT_OVF`.", // 19
    "  - Write `>= 1`: start counting:", // 20
    "    - Range `100 ms` with `CNT_GATE_MS`.", // 21
    "  - Sample C block inside list:", // 22
    "", // 23
    "    ```c", // 24
    "    uint32_t read_cnt(void) {", // 25
    "        return REG_READ(CNT_DETECT);", // 26
    "    }", // 27
    "    ```", // 28
    "", // 29
    "> [!NOTE]", // 30
    "> Callout body mentioning `CNT_STATUS`.", // 31
    "", // 32
    "```c", // 33
    "void init_gate(uint32_t ms) {", // 34
    "    REG_WRITE(CNT_GATE_MS, ms);", // 35
    "    REG_WRITE(CNT_STATUS, 0U);", // 36
    "}", // 37
    "```", // 38
  ].join("\n");

  it("records exact 1-based source line ranges even with frontmatter, extra blank lines, and tight blocks", () => {
    const { doc } = parseMarkdownToDoc(sampleDoc, { readOnly: true });

    // Frontmatter: lines 1..4
    const fm = resolveDocPosForLine(doc, 2);
    expect(fm?.kind).toBe("node");
    expect(fm?.node.type.name).toBe("frontmatter");
    expect(getNodeLineRange(fm!.node)).toEqual({ startLine: 1, endLine: 4 });

    // Heading at line 7 (after double blank line)
    const h1 = resolveDocPosForLine(doc, 7);
    expect(h1?.kind).toBe("node");
    expect(h1?.node.type.name).toBe("heading");
    expect(h1?.node.textContent).toContain("CNT_GATE_MS");

    // Tight paragraph at line 8 (no blank line after h1)
    const p8 = resolveDocPosForLine(doc, 8);
    expect(p8?.kind).toBe("node");
    expect(p8?.node.type.name).toBe("paragraph");
    expect(p8?.node.textContent).toContain("CNT_DETECT");
  });

  it("descends into GFM tables to resolve the exact table_row for each source line", () => {
    const { doc } = parseMarkdownToDoc(sampleDoc, { readOnly: true });

    const headerRow = resolveDocPosForLine(doc, 12);
    expect(headerRow?.kind).toBe("node");
    expect(headerRow?.node.type.name).toBe("table_row");
    expect(headerRow?.node.textContent).toContain("Offset");

    // Separator line 13 falls back cleanly to header row
    const sepRow = resolveDocPosForLine(doc, 13);
    expect(sepRow?.kind).toBe("node");
    expect(sepRow?.node.type.name).toBe("table_row");
    expect(sepRow?.node.textContent).toContain("Offset");

    const row14 = resolveDocPosForLine(doc, 14);
    expect(row14?.node.type.name).toBe("table_row");
    expect(row14?.node.textContent).toContain("CNT_GATE_MS");

    const row15 = resolveDocPosForLine(doc, 15);
    expect(row15?.node.type.name).toBe("table_row");
    expect(row15?.node.textContent).toContain("CNT_DETECT");

    const row16 = resolveDocPosForLine(doc, 16);
    expect(row16?.node.type.name).toBe("table_row");
    expect(row16?.node.textContent).toContain("CNT_STATUS");
  });

  it("descends into deeply nested bullet lists and nested fenced code blocks", () => {
    const { doc } = parseMarkdownToDoc(sampleDoc, { readOnly: true });

    const outer = resolveDocPosForLine(doc, 18);
    expect(outer?.kind).toBe("node");
    expect(outer?.node.type.name).toBe("paragraph");
    expect(outer?.node.textContent).toBe("Outer bullet:");

    const nested19 = resolveDocPosForLine(doc, 19);
    expect(nested19?.kind).toBe("node");
    expect(nested19?.node.type.name).toBe("paragraph");
    expect(nested19?.node.textContent).toContain("CNT_DETECT");

    const deep21 = resolveDocPosForLine(doc, 21);
    expect(deep21?.kind).toBe("node");
    expect(deep21?.node.type.name).toBe("paragraph");
    expect(deep21?.node.textContent).toContain("100 ms");

    // Nested fenced C block inside bullet list: fence line 24, line 26 is inner line 2
    const nestedCode = resolveDocPosForLine(doc, 26);
    expect(nestedCode?.kind).toBe("code_block");
    if (nestedCode?.kind === "code_block") {
      expect(nestedCode.innerLine).toBe(2);
      expect(nestedCode.node.textContent.split("\n")[nestedCode.innerLine - 1]).toContain(
        "CNT_DETECT"
      );
    }
  });

  it("resolves callout blockquote lines and top-level fenced code block lines accurately", () => {
    const { doc } = parseMarkdownToDoc(sampleDoc, { readOnly: true });

    const calloutBody = resolveDocPosForLine(doc, 31);
    expect(calloutBody?.kind).toBe("node");
    expect(calloutBody?.node.type.name).toBe("paragraph");
    expect(calloutBody?.node.textContent).toContain("CNT_STATUS");

    // Top-level code block: fence at line 33, code line 1 at line 34, line 36 -> inner line 3
    const topCode = resolveDocPosForLine(doc, 36);
    expect(topCode?.kind).toBe("code_block");
    if (topCode?.kind === "code_block") {
      expect(topCode.innerLine).toBe(3);
      expect(topCode.node.textContent.split("\n")[topCode.innerLine - 1]).toContain("CNT_STATUS");
    }
  });

  it("matches whole-word symbol occurrences without substring false positives", () => {
    expect(findWholeWordRanges("REG_READ(CNT_DETECT) + CNT_DETECT_MAX", "CNT_DETECT")).toEqual([
      { start: 9, end: 19 },
    ]);
    expect(findWholeWordRanges("中文CNT_DETECT说明", "CNT_DETECT")).toEqual([
      { start: 2, end: 12 },
    ]);
    expect(findWholeWordRanges("bl .Lenter_main ; .Lenter_main_2", ".Lenter_main")).toEqual([
      { start: 3, end: 15 },
    ]);
  });
});
