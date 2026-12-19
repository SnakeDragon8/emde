import { describe, expect, it } from "vitest";
import { documentReferences, identifierAt, scanReferences } from "@/services/references";
import {
  collectCodeScopes,
  highlightSpansToLineTokens,
  isBuiltinType,
  isUpperMacro,
  tokenizeCodeLine,
} from "@/utils/syntaxHighlight";

describe("Find References", () => {
  it("preserves all UTF-16 columns and skips comments, substrings, strings and directives", () => {
    const code = '#include <pin.h>\r\nint pin; /* pin\n pin */ pin=pin+pin2; // pin\n"pin"';
    const hits = scanReferences("a.cpp", code, "pin");
    expect(hits.map(h => [h.line, h.col, h.definition])).toEqual([
      [2, 5, true], [3, 9, false], [3, 13, false],
    ]);
    expect(identifierAt("a->x", 4)?.symbol).toBe("x");
    for (const text of ["int", "0x21", "// x", '"x"', "/* x */"]) {
      expect(identifierAt(text, text.length - 1)).toBeNull();
    }
  });

  it("ignores unfinished comments, raw literals and quoted macro text", () => {
    const code = [
      '#define TEXT "pin"',
      'auto s = R"tag(first',
      'pin)tag"; pin();',
      "/*",
      "pin",
    ].join("\n");
    expect(scanReferences("a.cpp", code, "pin").map(hit => hit.line)).toEqual([3]);
    expect(identifierAt(code, code.length)).toBeNull();
    expect(identifierAt(code, code.indexOf("pin)tag"))).toBeNull();
  });

  it("searches inline and fenced C++ code at Markdown positions with unsaved edits", async () => {
    const text = ["pin `obj.pin`", "~~~cpp", "int pin;", "~~~", "```js", "pin", "```"].join("\n");
    const hits = await documentReferences("pin", [], new Map([["a.md", text]]), async () => "");
    expect(hits.map(h => [h.line, h.col])).toEqual([[1, 10], [3, 5]]);
    expect(scanReferences("a.h", "#define FLAG 42\n#if FLAG", "FLAG").map(h => h.definition))
      .toEqual([true, false]);
  });

  it("never misclassifies bitwise AND, casts, or expressions as definitions", () => {
    const md = [
      "```c",
      "#define AS5048A_ANGLE_MASK 0x3FFFU",
      "uint16_t raw = (uint16_t)(raw_word & AS5048A_ANGLE_MASK);",
      "motor->elec_angle = (uint16_t)((mech_angle * cfg->pole_pairs) & AS5048A_ANGLE_MASK);",
      "if (raw_word & AS5048A_ANGLE_MASK) { return; }",
      "```",
    ].join("\n");
    const hits = scanReferences("docs/test.md", md, "AS5048A_ANGLE_MASK");
    expect(hits.map((h) => [h.line, h.definition])).toEqual([
      [2, true],
      [3, false],
      [4, false],
      [5, false],
    ]);

    const params = "void FOC_Step(MotorState_t *motor, const FocConfig_t *cfg) { motor->vbus_mv = 0; }";
    expect(scanReferences("foc.c", params, "motor").map((h) => h.definition)).toEqual([true, false]);
    expect(scanReferences("foc.c", params, "cfg").map((h) => h.definition)).toEqual([true]);

    const typedefSrc = "typedef struct {\n  uint32_t vbus_mv;\n} MotorState_t;";
    const tdHits = scanReferences("foc_types.h", typedefSrc, "MotorState_t");
    expect(tdHits).toHaveLength(1);
    expect(tdHits[0].definition).toBe(true);
    expect(tdHits[0].display).toBe("typedef struct MotorState_t");
  });

  it("unifies builtin types, compiler keywords, macros, fragment scopes, and Tree-sitter line tokens", () => {
    expect(isBuiltinType("uint8_t")).toBe(true);
    expect(isBuiltinType("uint32_t")).toBe(true);
    expect(isBuiltinType("uint_least8_t")).toBe(true);
    expect(isBuiltinType("int32_t")).toBe(true);
    expect(isBuiltinType("MotorState_t")).toBe(false);

    expect(isUpperMacro("__INT32_TYPE__")).toBe(true);
    expect(isUpperMacro("__IO")).toBe(true);
    expect(isUpperMacro("VBUS_LIMIT_MV")).toBe(true);
    expect(isUpperMacro("__attribute__")).toBe(false);

    expect(identifierAt("__attribute__((packed))", 3)).toBeNull();
    expect(identifierAt("int32_t x;", 2)?.symbol).toBe("int32_t");

    // Region excerpt with top-level statements must NOT promote locals to globals
    const region = [
      "const int32_t sqrt3_q10 = 1773; /* 旧版近似值 */",
      "int32_t u1 = v_beta;",
      "if (u1 > 0) return 1;",
    ].join("\n");
    const scopes = collectCodeScopes(region);
    expect(scopes.globals.has("sqrt3_q10")).toBe(false);
    expect(scopes.globals.has("u1")).toBe(false);

    // Inline code tokenizer marks stdint typedefs trackable & __attribute__ as non-trackable keyword
    const attrTokens = tokenizeCodeLine("typedef struct __attribute__((packed)) { int32_t x; }", "c");
    const attrTok = attrTokens.find((t) => t.text === "__attribute__");
    expect(attrTok?.kind).toBe("keyword");
    expect(attrTok?.trackable).toBeFalsy();
    const int32Tok = attrTokens.find((t) => t.text === "int32_t");
    expect(int32Tok?.kind).toBe("builtin-type");
    expect(int32Tok?.trackable).toBe(true);

    // Tree-sitter span -> per-line tokens preserves UTF-8 CJK columns & refines `#define` bodies
    const lines = ["/* 中文注释 */", "#define MASK 0x3FFFU", "int32_t val;"];
    const full = lines.join("\n");
    const enc = new TextEncoder();
    const byteOf = (needle: string) => enc.encode(full.slice(0, full.indexOf(needle))).length;
    const spans = [
      { startByte: 0, endByte: enc.encode(lines[0]).length, kind: "comment" },
      { startByte: byteOf("#define"), endByte: byteOf("#define") + 7, kind: "preproc" },
      { startByte: byteOf("MASK"), endByte: byteOf("MASK") + 4, kind: "preproc" },
      { startByte: byteOf("int32_t"), endByte: byteOf("int32_t") + 7, kind: "builtin-type" },
      { startByte: byteOf("val"), endByte: byteOf("val") + 3, kind: "variable" },
    ];
    const lineTokens = highlightSpansToLineTokens(full, lines, spans, "c");
    expect(lineTokens.map((row) => row.map((t) => t.text).join(""))).toEqual(lines);
    expect(lineTokens[1].find((t) => t.text === "0x3FFFU")?.kind).toBe("number");
    expect(lineTokens[2].find((t) => t.text === "int32_t")?.trackable).toBe(true);
    expect(lineTokens[2].find((t) => t.text === "val")?.trackable).toBe(true);
  });
});
