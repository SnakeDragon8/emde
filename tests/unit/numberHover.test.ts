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

    const neg1 = parseNumericLiteral("-1")!;
    expect(neg1.bitWidth).toBe(8);
    expect(neg1.hex).toBe("0xFF");
    expect(neg1.decPrimary).toBe("-1");
    expect(neg1.altIntLabel).toBe("u8");
    expect(neg1.altIntValue).toBe("255");
    expect(neg1.binGrouped).toBe("0b1111 1111");

    const neg128 = parseNumericLiteral("-128")!;
    expect(neg128.bitWidth).toBe(8);
    expect(neg128.hex).toBe("0x80");
    expect(neg128.decPrimary).toBe("-128");
    expect(neg128.altIntLabel).toBe("u8");
    expect(neg128.altIntValue).toBe("128");
    expect(neg128.binGrouped).toBe("0b1000 0000");

    const neg16 = parseNumericLiteral("-32,768")!;
    expect(neg16.bitWidth).toBe(16);
    expect(neg16.hex).toBe("0x8000");
    expect(neg16.decPrimary).toBe("-32768");
    expect(neg16.altIntLabel).toBe("u16");
    expect(neg16.altIntValue).toBe("32768");

    const neg32 = parseNumericLiteral("-2,147,483,648")!;
    expect(neg32.bitWidth).toBe(32);
    expect(neg32.hex).toBe("0x80000000");
    expect(neg32.decPrimary).toBe("-2147483648");
    expect(neg32.altIntLabel).toBe("u32");
    expect(neg32.altIntValue).toBe("2147483648");

    const msb8 = parseNumericLiteral("0x80")!;
    expect(msb8.bitWidth).toBe(8);
    expect(msb8.decPrimary).toBe("128");
    expect(msb8.altIntLabel).toBe("i8");
    expect(msb8.altIntValue).toBe("-128");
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

  it("parses comma-grouped integers, decimals (IEEE 754 f32/f64), and scientific notation cleanly", () => {
    // 1. Comma-grouped integers (`10,000`, `1,000,000`) with strict 3-digit grouping
    const tenK = parseNumericLiteral("10,000")!;
    expect(tenK).not.toBeNull();
    expect(tenK.isFloat).toBeFalsy();
    expect(tenK.value).toBe(10000n);
    expect(tenK.hex).toBe("0x2710");
    expect(tenK.decUnsigned).toBe("10000");
    expect(tenK.scientific).toContain("10 k");
    expect(parseNumericLiteral("1,00")).toBeNull();
    expect(parseNumericLiteral("1,2345")).toBeNull();

    // 2. Decimals (`10.00`, `10,000.50`, `3.14159f`) -> IEEE 754 binary32 & binary64
    const tenFloat = parseNumericLiteral("10.00")!;
    expect(tenFloat.isFloat).toBe(true);
    expect(tenFloat.decFormatted).toBe("10");
    expect(tenFloat.ieee754?.f32Hex).toBe("0x41200000");
    expect(tenFloat.ieee754?.f64Hex).toBe("0x4024000000000000");
    expect(tenFloat.exactIntHex).toBe("0x0A");
    const tenPeek = buildNumericLiteralPeek(tenFloat);
    expect(tenPeek.scopeLabel).toBe("f32 · IEEE 754");
    expect(tenPeek.metaRight).toBe("S=0 · 2³");
    expect(resolvePeekRadices(tenPeek)?.ieee754?.f32Hex).toBe("0x41200000");

    const groupedFloat = parseNumericLiteral("10,000.50")!;
    expect(groupedFloat.isFloat).toBe(true);
    expect(groupedFloat.decFormatted).toBe("10000.5");
    expect(groupedFloat.ieee754?.f32Hex).toBe("0x461C4200");

    // 3. Scientific notation (`1e6`, `1.5e-3`, `2.5×10^-3`, `10⁶`, `1.5 × 10⁻⁶`)
    const oneMeg = parseNumericLiteral("1e6")!;
    expect(oneMeg.isFloat).toBeFalsy();
    expect(oneMeg.value).toBe(1000000n);
    expect(oneMeg.hex).toBe("0x000F4240");
    expect(oneMeg.scientific).toContain("1 M");

    const milli = parseNumericLiteral("1.5e-3")!;
    expect(milli.isFloat).toBe(true);
    expect(milli.decFormatted).toBe("0.0015");
    expect(milli.ieee754?.f32Hex).toBe("0x3AC49BA6");
    expect(milli.scientific).toContain("1.5 m");

    const supPow = parseNumericLiteral("2.5×10⁻⁶")!;
    expect(supPow.isFloat).toBe(true);
    expect(supPow.decFormatted).toBe("0.0000025");
    expect(supPow.scientific).toContain("2.5 μ");

    const caretInt = parseNumericLiteral("10^6")!;
    expect(caretInt.isFloat).toBeFalsy();
    expect(caretInt.value).toBe(1000000n);

    // 4. Rejects version strings & IP addresses in token discovery
    expect(findNumberAtOffset("release v0.3.2 ready", 10)).toBeNull();
    expect(findNumberAtOffset("ip = 192.168.1.1", 8)).toBeNull();
    expect(findNumberAtOffset("gain = 10.00f;", 9)?.parsed.ieee754?.f32Hex).toBe("0x41200000");
    expect(findNumberAtOffset("dt = 1.5e-3;", 7)?.parsed.decFormatted).toBe("0.0015");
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
    expect(built.srcdoc).toContain("--emde-bg:#1d1d1f");
    expect(built.srcdoc).not.toContain('<script src="https://cdn.example.com/lib.js">');

    const sepia = buildSandboxedSrcdoc("<div>Hi</div>", "html", "sepia");
    expect(sepia.srcdoc).toContain("--emde-bg:#fffcf0");
  });
});
