import { describe, expect, it } from "vitest";
import { identifierAt } from "@/services/references";
import {
  collectCodeScopes,
  isBuiltinType,
  isUpperMacro,
  tokenizeCodeLine,
} from "@/utils/syntaxHighlight";

describe("Find References cursor extraction & lightweight token classification", () => {
  it("extracts valid identifiers while skipping keywords, numbers, comments, strings, and raw literals", () => {
    expect(identifierAt("a->x", 4)?.symbol).toBe("x");
    for (const text of ["int", "0x21", "// x", '"x"', "/* x */"]) {
      expect(identifierAt(text, text.length - 1)).toBeNull();
    }

    const code = [
      '#define TEXT "pin"',
      'auto s = R"tag(first',
      'pin)tag"; pin();',
      "/*",
      "pin",
    ].join("\n");
    expect(identifierAt(code, code.length)).toBeNull();
    expect(identifierAt(code, code.indexOf("pin)tag"))).toBeNull();
    expect(identifierAt(code, code.indexOf("pin()"))?.symbol).toBe("pin");
  });

  it("unifies builtin types, compiler keywords, macros, and fragment scopes", () => {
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
  });
});
