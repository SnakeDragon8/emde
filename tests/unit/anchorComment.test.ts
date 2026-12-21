import { describe, expect, it } from "vitest";
import { isSourceAnchorComment, parseSourceAnchorMeta } from "@/utils/anchorComment";

describe("anchorComment single-source parser", () => {
  it("parses symbol, region, lines, and hash attributes accurately", () => {
    const symRaw = '<!-- emde:src="firmware/Core/Src/uart.c" symbol="UART_Init" hash="8f3a1c2d" -->';
    expect(isSourceAnchorComment(symRaw)).toBe(true);
    expect(parseSourceAnchorMeta(symRaw)).toEqual({
      src: "firmware/Core/Src/uart.c",
      symbol: "UART_Init",
      region: undefined,
      lines: undefined,
      hash: "8f3a1c2d",
      locatorLabel: "UART_Init",
    });

    const regRaw = '<!-- emde:src="firmware/foc.c" region="current_loop" -->';
    expect(parseSourceAnchorMeta(regRaw)).toMatchObject({
      src: "firmware/foc.c",
      region: "current_loop",
      locatorLabel: "#current_loop",
    });

    const linesRaw = '<!-- emde:src="firmware/startup.S" lines="10-28" -->';
    expect(parseSourceAnchorMeta(linesRaw)).toMatchObject({
      src: "firmware/startup.S",
      lines: "10-28",
      locatorLabel: "L10-28",
    });
  });

  it("rejects ordinary HTML comments without emde:src", () => {
    const plain = "<!-- normal note about UART_Init -->";
    expect(isSourceAnchorComment(plain)).toBe(false);
    expect(parseSourceAnchorMeta(plain)).toBeNull();
  });
});
