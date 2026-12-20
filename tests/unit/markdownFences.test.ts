import { describe, expect, it } from "vitest";
import {
  findMarkdownFenceAt,
  findMarkdownInlineCodeAt,
  parseMarkdownFences,
} from "@/codeblock/markdownFences";
import { highlightCLikeWithInlineAsm } from "@/utils/syntaxHighlight";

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

  it("emits authoritative AST-compatible navigation roles in Web C/inline-asm highlighter", () => {
    const code = [
      '#include "board_config.h"',
      "static inline uint32_t test_fn(uint32_t raw_val) {",
      "  uint32_t pm = 0x20U;",
      '  __asm__ __volatile__("mrs %[p], primask\\n\\tbl FOC_Step\\n\\t" : [p] "=&r"(pm) : [in] "r"(raw_val));',
      "  return pm;",
      "}",
    ].join("\n");

    const spans = highlightCLikeWithInlineAsm("c", code);
    const spanAt = (needle: string, useLast = false) => {
      const idx = useLast ? code.lastIndexOf(needle) : code.indexOf(needle);
      return spans.find((s) => s.startByte === idx && s.endByte === idx + needle.length);
    };

    expect(spanAt('"board_config.h"')?.role).toBe("include");
    expect(spanAt("uint32_t")?.role).toBe("symbol");
    expect(spanAt("0x20U")?.role).toBe("number");
    expect(spanAt("FOC_Step")?.role).toBe("symbol");
    expect(spanAt("primask")?.role).toBeUndefined();
    expect(spanAt("%[p]")?.role).toBeUndefined();
    // Symbolic operand alias `[p]` -> `p` must have `preproc` color and NO nav role
    const aliasIdx = code.lastIndexOf("[p]") + 1;
    const aliasSpan = spans.find((s) => s.startByte === aliasIdx && s.endByte === aliasIdx + 1);
    expect(aliasSpan?.kind).toBe("preproc");
    expect(aliasSpan?.role).toBeUndefined();
  });
});
