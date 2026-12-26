import { describe, expect, it } from "vitest";
import { getCodeBlockPlugin } from "@/codeblock/codeBlockPlugins";
import {
  formatFieldMaskC,
  formatRegHexValue,
  formatRegisterAssignmentC,
  rewriteRegBlockValue,
} from "@/viewer";

describe("Phase 3.2 SVD reg / regdiff frontend contracts", () => {
  it("registers reg and regdiff plugins in CodeBlockPluginRegistry", () => {
    expect(getCodeBlockPlugin("reg")?.id).toBe("reg");
    expect(getCodeBlockPlugin("register")?.id).toBe("reg");
    expect(getCodeBlockPlugin("regdiff")?.id).toBe("regdiff");
  });

  it("formats C bit masks, assignment statements, and rewrites reg source cleanly", () => {
    expect(formatFieldMaskC(13, 1)).toBe("(1U << 13)");
    expect(formatFieldMaskC(5, 2)).toBe("(0x3U << 5)");
    expect(formatRegHexValue(0x200c, 32)).toBe("0x0000200C");
    expect(formatRegisterAssignmentC("USART1->CR1", 0x200c, 32, 0x000c)).toBe(
      "USART1->CR1 |= 0x00002000U;"
    );

    const src = "# svd: auto\nUSART1->CR1 = 0x0000000C\n";
    expect(rewriteRegBlockValue(src, "USART1->CR1", 0x200c, 32)).toBe(
      "# svd: auto\nUSART1->CR1 = 0x0000200C\n"
    );
  });
});
