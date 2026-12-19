import { describe, expect, it } from "vitest";
import { renderLatexHighlightedInto, tokenizeLatex } from "@/utils/latexHighlight";
import {
  findIncludeTargetAt,
  matchIncludeLine,
  parseIncludeSymbolName,
} from "@/utils/includeTarget";
import { findIncludeFallback } from "@/services/phase2Fallback";

describe("LaTeX syntax highlighting", () => {
  it("preserves every character verbatim and classifies environments, commands, operators and rainbow braces", () => {
    const formula =
      "\\begin{bmatrix} i_d \\\\ i_q \\end{bmatrix} = \\begin{bmatrix} \\cos\\theta_e & \\sin\\theta_e \\\\ -\\sin\\theta_e & \\cos\\theta_e \\end{bmatrix}, \\qquad G_{\\text{PI}}(z) = K_p + K_i \\frac{T_s}{1 - z^{-1}} % PID";
    const tokens = tokenizeLatex(formula);
    expect(tokens.map((t) => t.text).join("")).toBe(formula);

    expect(tokens.some((t) => t.kind === "env-cmd" && t.text === "\\begin")).toBe(true);
    expect(tokens.some((t) => t.kind === "env-cmd" && t.text === "\\end")).toBe(true);
    expect(tokens.some((t) => t.kind === "env-name" && t.text === "bmatrix")).toBe(true);
    expect(tokens.some((t) => t.kind === "cmd" && t.text === "\\cos")).toBe(true);
    expect(tokens.some((t) => t.kind === "cmd" && t.text === "\\frac")).toBe(true);
    expect(tokens.some((t) => t.kind === "struct" && t.text === "\\\\")).toBe(true);
    expect(tokens.some((t) => t.kind === "struct" && t.text === "&")).toBe(true);
    expect(tokens.some((t) => t.kind === "text-arg" && t.text === "PI")).toBe(true);
    expect(tokens.some((t) => t.kind === "script" && t.text === "_")).toBe(true);
    expect(tokens.some((t) => t.kind === "script" && t.text === "^")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.text === "1")).toBe(true);
    expect(tokens.some((t) => t.kind === "comment" && t.text === "% PID")).toBe(true);
    expect(tokens.some((t) => t.kind === "rb-0")).toBe(true);
    expect(tokens.some((t) => t.kind === "rb-1")).toBe(true);
    expect(tokens.some((t) => t.kind === "rb-unmatched")).toBe(false);
  });

  it("handles escaped delimiters, half-open intervals, and unmatched curly braces", () => {
    const valid = "a \\in [0, 1), \\{x \\mid x > 0\\} \\% 10";
    const validTokens = tokenizeLatex(valid);
    expect(validTokens.map((t) => t.text).join("")).toBe(valid);
    expect(validTokens.some((t) => t.kind === "rb-unmatched")).toBe(false);
    expect(validTokens.some((t) => t.kind === "comment")).toBe(false);

    const broken = "\\frac{a}{b";
    const brokenTokens = tokenizeLatex(broken);
    expect(brokenTokens.map((t) => t.text).join("")).toBe(broken);
    expect(brokenTokens.some((t) => t.kind === "rb-unmatched" && t.text === "{")).toBe(true);
  });

  it("renders color-only spans into a DOM host and preserves trailing empty lines", () => {
    const host = document.createElement("div");
    renderLatexHighlightedInto(host, "\\frac{a}{2}\n");
    expect(host.querySelector(".emde-latex-cmd")?.textContent).toBe("\\frac");
    expect(host.querySelector(".emde-latex-number")?.textContent).toBe("2");
    expect(host.textContent).toBe("\\frac{a}{2}\n\u200b");
  });
});

describe("#include header target parsing & fallback resolution", () => {
  it("parses quoted and angled include directives with exact inner offsets", () => {
    const line = '#include "motor_ctrl.h" // public header';
    const hit = matchIncludeLine(line);
    expect(hit).toEqual({
      raw: '"motor_ctrl.h"',
      path: "motor_ctrl.h",
      isSystem: false,
      start: 9,
      end: 23,
      innerStart: 10,
      innerEnd: 22,
    });
    expect(findIncludeTargetAt(line, 4)).toBeNull();
    expect(findIncludeTargetAt(line, 10)?.path).toBe("motor_ctrl.h");
    expect(findIncludeTargetAt(line, 25)).toBeNull();

    const sysLine = "  # include <stdint.h>";
    const sysHit = matchIncludeLine(sysLine);
    expect(sysHit?.isSystem).toBe(true);
    expect(sysHit?.raw).toBe("<stdint.h>");
    expect(parseIncludeSymbolName('"motor_ctrl.h"')).toEqual({
      path: "motor_ctrl.h",
      isSystem: false,
    });
    expect(parseIncludeSymbolName("MotorState_t")).toBeNull();
  });

  it("resolves workspace headers via includeDirs and sibling directories without false matches", () => {
    const files = new Map<string, string>([
      [
        "firmware/Core/Inc/motor_ctrl.h",
        "// FOC 驱动头文件\n#ifndef MOTOR_CTRL_H\n#define MOTOR_CTRL_H\n#endif\n",
      ],
      ["firmware/Core/Src/can_proto.c", '#include "motor_ctrl.h"\n'],
    ]);
    const res = findIncludeFallback(files, "motor_ctrl.h", '"motor_ctrl.h"', {
      currentFile: "firmware/Core/Src/can_proto.c",
      includeDirs: ["firmware/Core/Inc"],
    });
    expect(res).not.toBeNull();
    expect(res!.definition.kind).toBe("header");
    expect(res!.definition.name).toBe("motor_ctrl.h");
    expect(res!.definition.relPath).toBe("firmware/Core/Inc/motor_ctrl.h");
    expect(res!.definition.startLine).toBe(1);
    expect(res!.peek.kind).toBe("header");
    expect(res!.peek.scopeLabel).toBe("#include");
    expect(res!.peek.signature).toBe("firmware/Core/Inc/motor_ctrl.h");
    expect(res!.peek.metaRight).toBe("4 行");
    expect(res!.peek.docComment).toBe("FOC 驱动头文件");
  });
});
