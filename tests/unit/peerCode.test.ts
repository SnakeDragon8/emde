import { describe, expect, it } from "vitest";
import { parseMarkdownToDoc } from "@/editor/markdownRoundtrip";
import { collectCLikePeerCode, isCLikeLang, sanitizePeerCBlock } from "@/codeblock/peerCode";

describe("peerCode C/C++ filtering and block-comment isolation", () => {
  it("recognizes C/C++ language tags and rejects non-C languages", () => {
    expect(isCLikeLang("c")).toBe(true);
    expect(isCLikeLang("CPP")).toBe(true);
    expect(isCLikeLang("c++")).toBe(true);
    expect(isCLikeLang("h")).toBe(true);
    expect(isCLikeLang("hpp")).toBe(true);
    expect(isCLikeLang("mermaid")).toBe(false);
    expect(isCLikeLang("html")).toBe(false);
    expect(isCLikeLang("json")).toBe(false);
    expect(isCLikeLang("yaml")).toBe(false);
    expect(isCLikeLang("rust")).toBe(false);
    expect(isCLikeLang("")).toBe(false);
  });

  it("sanitizes unclosed /* block comments and trailing backslash continuations", () => {
    expect(sanitizePeerCBlock("#define A 1\n/* unclosed note")).toBe(
      "#define A 1\n/* unclosed note\n*/"
    );
    // `/*` inside string literals or line comments must NOT be treated as unclosed block comments
    expect(sanitizePeerCBlock('const char *s = "/* literal";')).toBe(
      'const char *s = "/* literal";'
    );
    expect(sanitizePeerCBlock("// /* line comment\nint x = 0;")).toBe(
      "// /* line comment\nint x = 0;"
    );
    // Properly closed comment stays untouched
    expect(sanitizePeerCBlock("/* ok */ int y = 2;")).toBe("/* ok */ int y = 2;");
    // Trailing macro continuation backslash gets a terminating newline
    expect(sanitizePeerCBlock("#define FOO \\")).toBe("#define FOO \\\n");
  });

  it("collects only C/C++ code blocks, isolates unclosed comments, and honors excludePos", () => {
    const md = [
      "```mermaid",
      "graph TD; A-->B;",
      "```",
      "",
      "```c",
      "#define SYS_CLK 168000000U",
      "/* dangling comment",
      "```",
      "",
      "```json",
      "{\"foo\": 1}",
      "```",
      "",
      "```hpp",
      "struct MotorCfg { int poles; };",
      "```",
      "",
      "```html live",
      "<div>preview</div>",
      "```",
    ].join("\n");

    const { doc } = parseMarkdownToDoc(md);
    const collected = collectCLikePeerCode(doc);
    expect(collected).toBeDefined();
    expect(collected).toContain("#define SYS_CLK 168000000U");
    expect(collected).toContain("/* dangling comment\n*/");
    expect(collected).toContain("struct MotorCfg { int poles; };");
    expect(collected).not.toContain("graph TD");
    expect(collected).not.toContain('"foo"');
    expect(collected).not.toContain("<div>preview</div>");

    // Exclude the first C block by its document position
    let cBlockPos: number | undefined;
    doc.descendants((node, pos) => {
      if (node.type.name === "code_block" && node.attrs.language === "c") {
        cBlockPos = pos;
        return false;
      }
      return true;
    });
    expect(cBlockPos).toBeDefined();
    const excludingFirst = collectCLikePeerCode(doc, cBlockPos);
    expect(excludingFirst).not.toContain("SYS_CLK");
    expect(excludingFirst).toContain("struct MotorCfg");
  });
});
