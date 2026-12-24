import { describe, expect, it } from "vitest";
import {
  findMarkdownFenceAt,
  findMarkdownInlineCodeAt,
  parseMarkdownFences,
} from "@/codeblock/markdownFences";

describe("markdownFences unified parser", () => {
  it("extracts CommonMark fences, anchor comments, line spans, and exact UTF-16 ranges", () => {
    const md = [
      "# Title",
      "",
      '<!-- emde:src="firmware/Core/Src/foc_core.c" lines="12-16" -->',
      "```c",
      "uint32_t x = 1U;",
      "return x;",
      "```",
      "",
      "Some `FOC_StepCurrentLoop` prose.",
      "",
      "~~~asm",
      "Reset_Handler:",
      "  bl FOC_StepCurrentLoop",
      "~~~",
    ].join("\n");

    const regions = parseMarkdownFences(md);
    expect(regions).toHaveLength(2);

    expect(regions[0].language).toBe("c");
    expect(regions[0].startLine).toBe(5);
    expect(regions[0].endLine).toBe(6);
    expect(regions[0].code).toBe("uint32_t x = 1U;\nreturn x;");
    expect(regions[0].anchor).toEqual({
      src: "firmware/Core/Src/foc_core.c",
      startLine: 12,
    });
    expect(md.slice(regions[0].contentFrom, regions[0].contentTo)).toBe(regions[0].code);

    expect(regions[1].language).toBe("asm");
    expect(regions[1].startLine).toBe(12);
    expect(regions[1].endLine).toBe(13);
    expect(regions[1].anchor).toBeNull();
    expect(md.slice(regions[1].contentFrom, regions[1].contentTo)).toBe(
      "Reset_Handler:\n  bl FOC_StepCurrentLoop"
    );

    // Binary lookup finds active fence and returns null on prose
    expect(findMarkdownFenceAt(regions, regions[0].contentFrom + 3)?.language).toBe("c");
    expect(findMarkdownFenceAt(regions, regions[1].contentFrom + 5)?.language).toBe("asm");
    expect(findMarkdownFenceAt(regions, md.indexOf("Some `FOC"))).toBeNull();

    // Inline backtick detection on prose line
    const proseLine = "Some `FOC_StepCurrentLoop` prose.";
    const symOffset = proseLine.indexOf("FOC_Step");
    const hit = findMarkdownInlineCodeAt(proseLine, symOffset + 4);
    expect(hit).toEqual({
      start: 6,
      end: 25,
      text: "FOC_StepCurrentLoop",
    });
    expect(findMarkdownInlineCodeAt(proseLine, 2)).toBeNull();
  });
});
