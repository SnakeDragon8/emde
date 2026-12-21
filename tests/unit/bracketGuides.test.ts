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
});
