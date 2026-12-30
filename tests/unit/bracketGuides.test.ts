import { describe, expect, it } from "vitest";
import {
  buildDashedGuideStyle,
  findActiveScope,
  getGuidesForLine,
  isPosInCommentOrString,
  scanBracketGuides,
} from "@/utils/bracketGuides";

describe("Rainbow Brackets & Dashed Vertical Scope Guides", () => {
  it("assigns matching nested rainbow depths while skipping comments and strings", () => {
    const code = [
      'void FOC_Step(MotorState_t *m) {',
      '    // comment with unmatched ( [ {',
      '    /* block comment ) ] } */',
      '    const char *s = "{[()]}";',
      '    if ((m->flags & arr[0]) != 0U) {',
      '        return;',
      '    }',
      '}',
    ].join("\n");

    const res = scanBracketGuides(code);
    // Comments and string literal brackets must NEVER appear in brackets
    expect(res.byPos.has(code.indexOf("( [ {"))).toBe(false);
    expect(res.byPos.has(code.indexOf(") ] }"))).toBe(false);
    expect(res.byPos.has(code.indexOf("{[()]}"))).toBe(false);

    // Outer function `{` and `}` pair at depth 0
    const fnOpen = code.indexOf("{");
    const fnClose = code.lastIndexOf("}");
    expect(res.byPos.get(fnOpen)?.depth).toBe(0);
    expect(res.byPos.get(fnOpen)?.matchPos).toBe(fnClose);
    expect(res.byPos.get(fnClose)?.depth).toBe(0);
    expect(res.byPos.get(fnClose)?.matchPos).toBe(fnOpen);

    // Inside fn `{` (depth 0 -> stack len 1): `if (` is depth 1, inner `(` is depth 2, `[0]` is depth 3!
    const ifOpen = code.indexOf("((");
    expect(res.byPos.get(ifOpen)?.depth).toBe(1);
    expect(res.byPos.get(ifOpen + 1)?.depth).toBe(2);
    const arrOpen = code.indexOf("[0]");
    expect(res.byPos.get(arrOpen)?.depth).toBe(3);
    expect(res.byPos.get(arrOpen + 2)?.depth).toBe(3);

    // Multi-line vertical scope guides for both outer function (col 0) and inner `if` (col 4)
    expect(res.scopes).toHaveLength(2);
    const returnLineIdx = 5;
    const active = findActiveScope(res.scopes, code.indexOf("return"), returnLineIdx);
    expect(active?.guideCol).toBe(4);
    expect(active?.depth).toBe(1);

    const guides = getGuidesForLine(res.scopes, returnLineIdx, active);
    expect(guides).toEqual([
      { col: 0, depth: 0, active: false },
      { col: 4, depth: 1, active: true },
    ]);

    const style = buildDashedGuideStyle(guides, 6);
    expect(style?.backgroundImage).toContain("var(--emde-guide-muted)");
    expect(style?.backgroundImage).toContain("var(--emde-rb-1)");
    expect(style?.backgroundPosition).toBe("calc(6px + 0ch + 0.35ch) 0, calc(6px + 4ch + 0.35ch) 0");

    // When CodeMirror's actual measured character advance is supplied, guide positions use exact px
    const measuredStyle = buildDashedGuideStyle(guides, 6, 8.7);
    expect(measuredStyle?.backgroundPosition).toBe(
      `${(6 + 0.35 * 8.7).toFixed(2)}px 0, ${(6 + 4.35 * 8.7).toFixed(2)}px 0`
    );
    expect(measuredStyle?.backgroundSize).toBe("1px 100%, 1px 100%");

    // On soft-wrapped lines, passing maxHeightPx caps the guide to the first visual line height
    const wrappedStyle = buildDashedGuideStyle(guides, 6, 8.7, 21.4);
    expect(wrappedStyle?.backgroundSize).toBe("1px 21px, 1px 21px");
  });

  it("flags unmatched closing brackets and detects comment/string positions accurately", () => {
    const code = 'int x = 1; // word\n/* multi\n   comment */\nconst char *s = "hello";\n}';
    const res = scanBracketGuides(code);
    const stray = res.byPos.get(code.lastIndexOf("}"));
    expect(stray?.unmatched).toBe(true);

    expect(isPosInCommentOrString(code, code.indexOf("x"))).toBe(false);
    expect(isPosInCommentOrString(code, code.indexOf("word"))).toBe(true);
    expect(isPosInCommentOrString(code, code.indexOf("comment"))).toBe(true);
    expect(isPosInCommentOrString(code, code.indexOf("hello"))).toBe(true);
  });

  it("respects language-specific comments, C++14 digit separators, and Rust lifetimes", () => {
    // Python `#` comment must hide unmatched parens while preserving real code parens
    const py = "def calc(x): # unmatched ([\n    return (x + 1)\n";
    const pyRes = scanBracketGuides(py, "python");
    expect(pyRes.byPos.has(py.indexOf("(["))).toBe(false);
    expect(pyRes.byPos.get(py.indexOf("(x + 1)"))?.matchPos).toBe(py.lastIndexOf(")"));
    expect(isPosInCommentOrString(py, py.indexOf("unmatched"), "python")).toBe(true);

    // ASM `;` comment hides unmatched braces while preserving real register list `{r0-r3, lr}`
    const asm = "push {r0-r3, lr} ; comment with ([\n";
    const asmRes = scanBracketGuides(asm, "armasm");
    expect(asmRes.byPos.has(asm.indexOf("(["))).toBe(false);
    expect(asmRes.byPos.get(asm.indexOf("{"))?.matchPos).toBe(asm.indexOf("}"));

    // C++14 digit separator `1'000'000` must NOT start a char literal that swallows `(a + b)`
    const cpp = "int hz = 1'000'000 + (a + b);\n";
    const cppRes = scanBracketGuides(cpp, "cpp");
    expect(cppRes.byPos.get(cpp.indexOf("(a"))?.matchPos).toBe(cpp.indexOf(")"));
    expect(isPosInCommentOrString(cpp, cpp.indexOf("a + b"), "cpp")).toBe(false);

    // Rust lifetime `'a` must NOT swallow `&'a [u8]` brackets, while char literal `'('` IS skipped
    const rs = "fn parse<'a>(buf: &'a [u8]) -> bool { buf[0] == b'(' }\n";
    const rsRes = scanBracketGuides(rs, "rust");
    expect(rsRes.byPos.get(rs.indexOf("(buf"))?.matchPos).toBe(rs.indexOf(") ->"));
    expect(rsRes.byPos.get(rs.indexOf("[u8]"))?.matchPos).toBe(rs.indexOf("])"));
    expect(rsRes.byPos.has(rs.indexOf("'('") + 1)).toBe(false);
    expect(isPosInCommentOrString(rs, rs.indexOf("u8"), "rust")).toBe(false);

    // SQL `--` line comment hides unmatched parens
    const sql = "SELECT (1 + 2) -- ignored ([\nFROM regs;\n";
    const sqlRes = scanBracketGuides(sql, "sql");
    expect(sqlRes.byPos.has(sql.indexOf("(["))).toBe(false);
    expect(sqlRes.byPos.get(sql.indexOf("(1"))?.matchPos).toBe(sql.indexOf("2)") + 1);
  });

  it("never misparses Verilog/SystemVerilog sized literals or VHDL attributes as single-quoted strings", () => {
    // Exact user-reported Verilog case: `14'h0002` + `{13'd0, ..., frame_seq}` must match `{` and `}` cleanly
    const verilog = [
      "always @(*) begin",
      "    if (!rd_en) begin",
      "        mem_ahb_hrdata = 32'd0;",
      "    end else begin",
      "        case (reg_addr)",
      "            14'h0000: mem_ahb_hrdata = reg_gate_ms;",
      "            14'h0001: mem_ahb_hrdata = reg_cnt_detect;",
      "            14'h0002: mem_ahb_hrdata = {13'd0, running, cnt_ovf, data_valid, frame_seq};",
      "            default:  mem_ahb_hrdata = 32'd0;",
      "        endcase",
      "    end",
      "end",
    ].join("\n");

    for (const lang of ["verilog", "sv", "systemverilog", "v"]) {
      const res = scanBracketGuides(verilog, lang);
      const openBrace = verilog.indexOf("{");
      const closeBrace = verilog.indexOf("}");
      expect(res.byPos.get(openBrace)?.matchPos, `${lang} { should match }`).toBe(closeBrace);
      expect(res.byPos.get(closeBrace)?.unmatched, `${lang} } must not be unmatched`).toBeFalsy();
      expect(res.byPos.get(closeBrace)?.matchPos).toBe(openBrace);
      expect(isPosInCommentOrString(verilog, verilog.indexOf("running"), lang)).toBe(false);
    }

    // SystemVerilog assignment pattern `'{a, b}` and cast `int'(x)`
    const sv = "logic [7:0] arr [0:1] = '{8'hAA, int'(val)};\n";
    const svRes = scanBracketGuides(sv, "sv");
    expect(svRes.byPos.get(sv.indexOf("{"))?.matchPos).toBe(sv.indexOf("}"));
    expect(svRes.byPos.get(sv.indexOf("(val)"))?.matchPos).toBe(sv.indexOf(")};"));

    // VHDL attribute tick `clk'event` must NOT swallow parens, while `'('` IS skipped
    const vhdl = "if (clk'event and clk = '1') then ch <= '('; end if;\n";
    const vhdlRes = scanBracketGuides(vhdl, "vhdl");
    expect(vhdlRes.byPos.get(vhdl.indexOf("(clk"))?.matchPos).toBe(vhdl.indexOf(") then"));
    expect(vhdlRes.byPos.has(vhdl.indexOf("'('") + 1)).toBe(false);

    // C preprocessor apostrophe `#warning don't` must NOT swallow following brackets on the line
    const cPreproc = "#error don't use (x)\nint f(void) { return (1); }\n";
    const cRes = scanBracketGuides(cPreproc, "c");
    expect(cRes.byPos.get(cPreproc.indexOf("(x)"))?.matchPos).toBe(cPreproc.indexOf(")\n"));
    expect(cRes.byPos.get(cPreproc.indexOf("{"))?.matchPos).toBe(cPreproc.lastIndexOf("}"));
  });
});
