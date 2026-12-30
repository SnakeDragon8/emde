import { describe, expect, it } from "vitest";
import { rewriteCalcSourceOverrides } from "@/viewer/calc/calcRewrite";
import { getCodeBlockPlugin } from "@/codeblock/codeBlockPlugins";

describe("Phase 4.1 memmap & calc plugins", () => {
  it("registers memmap and calc plugins with defaultPreview and templates", () => {
    const mm = getCodeBlockPlugin("memmap");
    expect(mm).not.toBeNull();
    expect(mm?.id).toBe("memmap");
    expect(mm?.defaultPreview({ language: "memmap", info: "memmap", live: false, hasContent: true })).toBe(true);
    expect(mm?.slashItem?.iconKind).toBe("memmap");

    const calc = getCodeBlockPlugin("calc");
    expect(calc).not.toBeNull();
    expect(calc?.id).toBe("calc");
    expect(calc?.defaultPreview({ language: "calc", info: "calc", live: false, hasContent: true })).toBe(true);
    expect(calc?.slashItem?.iconKind).toBe("calc");
  });

  it("rewrites only overridden input variables while preserving comments and directives", () => {
    const src = [
      "# title: PWM Calc",
      "f_clk = 168MHz",
      "psc = 0  # @range(0, 15, 1) prescaler",
      "arr = 4199  // @range(100, 10000, 1) reload",
      "f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz)",
      "assert f_pwm == 20kHz +/- 1%",
    ].join("\n");

    const rewritten = rewriteCalcSourceOverrides(src, { psc: 1, arr: 2099 });
    expect(rewritten).toContain("f_clk = 168MHz");
    expect(rewritten).toContain("psc = 1  # @range(0, 15, 1) prescaler");
    expect(rewritten).toContain("arr = 2099  // @range(100, 10000, 1) reload");
    expect(rewritten).toContain("f_pwm = f_clk / (2 * (psc + 1) * (arr + 1)) # @unit(Hz)");
    expect(rewritten).toContain("assert f_pwm == 20kHz +/- 1%");

    // Engineering-unit string overrides preserve clean SI suffix instead of raw scientific notation
    const siRewritten = rewriteCalcSourceOverrides(
      "c_filt = 10nF  # 采样滤波电容\nr_filt = 1kOhm",
      { c_filt: "22nF", r_filt: "2.2kOhm" }
    );
    expect(siRewritten).toContain("c_filt = 22nF  # 采样滤波电容");
    expect(siRewritten).toContain("r_filt = 2.2kOhm");
  });
});
