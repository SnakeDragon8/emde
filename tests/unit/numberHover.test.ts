import { describe, expect, it } from "vitest";
import {
  buildNumericLiteralPeek,
  findNumberAtOffset,
  parseNumericLiteral,
  resolvePeekRadices,
} from "@/codeblock/engineeringDashboard";
import { buildSandboxedSrcdoc } from "@/viewers/htmlSandboxUtils";

describe("Number Hover & Sandbox Security Utils", () => {
  it("parses hex, binary, octal, decimal, and suffix literals accurately while preserving literal width", () => {
    const hex32 = parseNumericLiteral("0x0000200CUL");
    expect(hex32).not.toBeNull();
    expect(hex32!.bitWidth).toBe(32);
    expect(hex32!.hex).toBe("0x0000200C");
    expect(hex32!.decUnsigned).toBe("8204");
    expect(hex32!.binGrouped).toBe("0b0000 0000 0000 0000 0010 0000 0000 1100");

    const hex16 = parseNumericLiteral("0x200C");
    expect(hex16!.bitWidth).toBe(16);
    expect(hex16!.hex).toBe("0x200C");
    expect(hex16!.binGrouped).toBe("0b0010 0000 0000 1100");

    const bin = parseNumericLiteral("0b1011_0010");
    expect(bin!.decUnsigned).toBe("178");
    expect(bin!.hex).toBe("0xB2");

    const ascii = parseNumericLiteral("0x41");
    expect(ascii!.ascii).toBe("'A'");

    const neg = parseNumericLiteral("-1");
    expect(neg!.hex).toBe("0xFFFFFFFF");
  });

  it("builds unified Ctrl+Hover numeric peeks and resolves padded macro radices without duplication", () => {
    const bit15 = parseNumericLiteral("0x8000U")!;
    const peek15 = buildNumericLiteralPeek(bit15);
    expect(peek15.kind).toBe("number");
    expect(peek15.signature).toBe("");
    expect(peek15.scopeLabel).toBe("16-bit");
    expect(peek15.metaRight).toBe("bit[15]");

    const mask = parseNumericLiteral("0x3FFFU")!;
    expect(buildNumericLiteralPeek(mask).metaRight).toBe("bits[13:0]");

    const plainDec = parseNumericLiteral("512")!;
    expect(buildNumericLiteralPeek(plainDec).metaRight).toBeNull();

    const paddedMacroRadices = resolvePeekRadices({
      kind: "macro",
      signature: "REG_INIT  (0x0000200CU)",
      numericValue: 0x200c,
      numericRaw: "(0x0000200CU)",
    });
    expect(paddedMacroRadices?.bitWidth).toBe(32);
    expect(paddedMacroRadices?.hex).toBe("0x0000200C");
    expect(paddedMacroRadices?.decUnsigned).toBe("8204");

    const shiftMacroRadices = resolvePeekRadices({
      kind: "macro",
      signature: "TIM1_BDTR_MOE  (1U << 15)",
      numericValue: 32768,
      numericRaw: "(1U << 15)",
    });
    expect(shiftMacroRadices?.hex).toBe("0x8000");
    expect(shiftMacroRadices?.decUnsigned).toBe("32768");
    expect(shiftMacroRadices?.binGrouped).toBe("0b1000 0000 0000 0000");

    expect(
      resolvePeekRadices({
        kind: "param",
        signature: "MotorState_t *motor",
      })
    ).toBeNull();
  });

  it("finds numeric literal at cursor column inside C line", () => {
    const line = "    uint32_t cr1 = 0x0000200C;";
    const hit = findNumberAtOffset(line, 22);
    expect(hit).not.toBeNull();
    expect(hit!.parsed.hex).toBe("0x0000200C");
  });

  it("injects strict CSP and blocks external CDN script/link tags offline", () => {
    const raw = `<html><head><script src="https://cdn.example.com/lib.js"></script><link rel="stylesheet" href="https://cdn.example.com/a.css"></head><body><div>OK</div></body></html>`;
    const built = buildSandboxedSrcdoc(raw, "html", "dark");
    expect(built.blockedExternalUrls).toEqual([
      "https://cdn.example.com/lib.js",
      "https://cdn.example.com/a.css",
    ]);
    expect(built.srcdoc).toContain("Content-Security-Policy");
    expect(built.srcdoc).toContain("connect-src 'none'");
    expect(built.srcdoc).toContain("--emde-bg:#0f0f10");
    expect(built.srcdoc).not.toContain('<script src="https://cdn.example.com/lib.js">');

    const sepia = buildSandboxedSrcdoc("<div>Hi</div>", "html", "sepia");
    expect(sepia.srcdoc).toContain("--emde-bg:#f8f4ec");
  });
});
