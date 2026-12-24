import { describe, expect, it } from "vitest";
import {
  parseMarkdownToDoc,
  serializeDocToMarkdown,
} from "@/editor/markdownRoundtrip";
import { emdeSchema } from "@/editor/schema";

describe("Markdown Round-trip Consistency", () => {
  const sampleDoc = [
    "---",
    "title: UART 驱动说明",
    "target: STM32F407",
    "---",
    "",
    "# STM32F4 UART 驱动",
    "",
    "第一段普通说明文字。",
    "",
    "* 使用星号的无序列表项一",
    "* 使用星号的无序列表项二",
    "",
    "<!-- emde:src=\"firmware/uart.c\" symbol=\"UART_Init\" hash=\"8f3a1c2d\" -->",
    "~~~c",
    "void UART_Init(void) {",
    "    uint32_t cr1 = 0x200C;",
    "}",
    "~~~",
    "",
    "![DMA 流程](../.emde/diagrams/dma_flow.png#emde=dma_flow.emde.html)",
    "",
    "![手册切片](../datasheets/STM32F4.pdf#page=542&rect=80,150,920,480)",
    "",
  ].join("\n");

  it("preserves exact formatting verbatim when nothing is edited", () => {
    const { doc, ctx } = parseMarkdownToDoc(sampleDoc);
    const out = serializeDocToMarkdown(doc, ctx);
    expect(out).toBe(sampleDoc);
  });

  it("only changes the edited paragraph while keeping frontmatter, comments, tilde fence, star list, and #fragments intact", () => {
    const { doc, ctx } = parseMarkdownToDoc(sampleDoc);

    // Replace only the paragraph "第一段普通说明文字。"
    const children = [];
    for (let i = 0; i < doc.childCount; i++) {
      const child = doc.child(i);
      if (child.type.name === "paragraph" && child.textContent === "第一段普通说明文字。") {
        children.push(
          emdeSchema.nodes.paragraph.create(null, [
            emdeSchema.text("第一段已修改说明文字。"),
          ])
        );
      } else {
        children.push(child);
      }
    }
    const editedDoc = emdeSchema.nodes.doc.create(null, children);
    const out = serializeDocToMarkdown(editedDoc, ctx);

    const origLines = sampleDoc.split("\n");
    const nextLines = out.split("\n");
    expect(nextLines.length).toBe(origLines.length);

    let changedCount = 0;
    for (let i = 0; i < origLines.length; i++) {
      if (origLines[i] !== nextLines[i]) changedCount++;
    }
    expect(changedCount).toBe(1);
    expect(out).toContain("<!-- emde:src=\"firmware/uart.c\" symbol=\"UART_Init\" hash=\"8f3a1c2d\" -->");
    expect(out).toContain("~~~c");
    expect(out).toContain("* 使用星号的无序列表项一");
    expect(out).toContain("#emde=dma_flow.emde.html");
    expect(out).toContain("#page=542&rect=80,150,920,480");
  });

  it("preserves CRLF line endings", () => {
    const crlf = "# Title\r\n\r\nHello world\r\n";
    const { doc, ctx } = parseMarkdownToDoc(crlf);
    expect(serializeDocToMarkdown(doc, ctx)).toBe(crlf);
  });

  it("parses and round-trips GFM callouts cleanly (untouched verbatim and edited fresh)", () => {
    const src = [
      "> [!NOTE]",
      "> 寄存器 `CNT_GATE_MS` 写 `0` 立即停止计数。",
      "",
      "> [!WARNING]",
      "> 不要在中断里阻塞等待。",
      ">",
      "> 请改用 DMA 半满标志。",
    ].join("\n");
    const { doc, ctx } = parseMarkdownToDoc(src);
    expect(doc.child(0).type.name).toBe("blockquote");
    expect(doc.child(0).attrs.callout).toBe("note");
    expect(doc.child(0).textContent).toContain("CNT_GATE_MS");
    expect(doc.child(0).textContent).not.toContain("[!NOTE]");

    expect(doc.child(1).type.name).toBe("blockquote");
    expect(doc.child(1).attrs.callout).toBe("warning");
    expect(doc.child(1).childCount).toBe(2);
    expect(serializeDocToMarkdown(doc, ctx)).toBe(src);

    // Fresh serialization of edited callout preserves `> [!TIP]` header
    const freshCallout = emdeSchema.nodes.blockquote.create({ callout: "tip" }, [
      emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("使用 Q12 定点数避免浮点开销")]),
    ]);
    const editedDoc = emdeSchema.nodes.doc.create(null, [freshCallout]);
    expect(serializeDocToMarkdown(editedDoc)).toBe("> [!TIP]\n> 使用 Q12 定点数避免浮点开销");
  });

  it("parses ==highlight== and safe inline HTML without corrupting C equality or table rows", () => {
    const src = [
      "常规范围 ==100 ms ~ 10,000 ms== 与 ==`≤ 40,000 ms` (40s)==，但条件 a == 0 && b == 1 不应被误判。",
      "",
      "芯片电源 V<sub>DD</sub> 范围 2<sup>32</sup>-1，快捷键 <kbd>Ctrl+S</kbd>，<u>下划线</u>。",
      "",
      "| 名称 | 复位值 | 说明 |",
      "| :--- | :---: | :--- |",
      "| `CNT_GATE_MS` | `0x03E8`<br>`(1000)` | 第一行<br>第二行 |",
    ].join("\n");

    const { doc, ctx } = parseMarkdownToDoc(src);

    // 1. Highlight mark applied ONLY to ==...== spans (including nested inline code), NOT `a == 0 && b == 1`
    const p0 = doc.child(0);
    const highlightedTexts: string[] = [];
    p0.forEach((child) => {
      if (child.isText && child.marks.some((m) => m.type === emdeSchema.marks.highlight)) {
        highlightedTexts.push(child.text || "");
      }
    });
    expect(highlightedTexts).toEqual(["100 ms ~ 10,000 ms", "≤ 40,000 ms", " (40s)"]);
    expect(p0.textContent).toContain("a == 0 && b == 1");

    // 2. Inline HTML marks parsed into structured ProseMirror marks
    const p1 = doc.child(1);
    const markNames = new Set<string>();
    p1.forEach((child) => child.marks.forEach((m) => markNames.add(m.type.name)));
    expect(markNames.has("sub")).toBe(true);
    expect(markNames.has("sup")).toBe(true);
    expect(markNames.has("kbd")).toBe(true);
    expect(markNames.has("underline")).toBe(true);

    // 3. `<br>` inside table cells parses as hard_break and serializes back as `<br>` (never breaks table!)
    const tbl = doc.child(2);
    let brCount = 0;
    tbl.descendants((n) => {
      if (n.type === emdeSchema.nodes.hard_break) brCount++;
    });
    expect(brCount).toBe(2);

    // Force fresh serialization (strip rawHash) to verify serializer emits valid single-line table rows
    const strippedTable = emdeSchema.nodes.table.create(null, tbl.content);
    const freshMd = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [strippedTable]));
    expect(freshMd.split("\n").length).toBe(3);
    expect(freshMd).toContain("`0x03E8`<br>`(1000)`");
    expect(freshMd).toContain("第一行<br>第二行");

    // Verbatim roundtrip stays exact
    expect(serializeDocToMarkdown(doc, ctx)).toBe(src);
  });

  it("keeps unclosed or unsupported inline HTML tags safe as literal text", () => {
    const src = "未闭合 <u>标签 与 <custom>自定义</custom> 文本";
    const { doc } = parseMarkdownToDoc(src);
    expect(doc.child(0).textContent).toContain("<u>");
    expect(doc.child(0).textContent).toContain("<custom>");
  });

  it("parses single-line $$...$$ blocks and inline math without markdown-it eating LaTeX escapes", () => {
    const src = [
      "$$ \\text{Freq (Hz)} = \\frac{\\text{CNT\\_DETECT} \\times 1000}{\\text{CNT\\_GATE\\_MS}} $$",
      "",
      "行内公式 $i_a, i_b$ 与带转义下划线 $\\text{CNT\\_DETECT} + a_1 * b_2 * c_3$ 与宽松空格 $ \\text{Freq} = x\\_1 $。",
      "",
      "货币价格 $5 和 $10 以及转义 \\$100 不应误判为公式。",
    ].join("\n");

    const { doc, ctx } = parseMarkdownToDoc(src);

    // 1. Single-line `$$ ... $$` parses as a real `math_block` with `\_` preserved verbatim
    expect(doc.child(0).type.name).toBe("math_block");
    expect(doc.child(0).attrs.latex).toBe(
      "\\text{Freq (Hz)} = \\frac{\\text{CNT\\_DETECT} \\times 1000}{\\text{CNT\\_GATE\\_MS}}"
    );

    // 2. Inline math preserves `_`, `\_`, and `*` verbatim without markdown-it unescaping or italicizing
    const inlineMath: string[] = [];
    doc.child(1).forEach((child) => {
      if (child.type === emdeSchema.nodes.math_inline) {
        inlineMath.push(String(child.attrs.latex));
      }
    });
    expect(inlineMath).toEqual([
      "i_a, i_b",
      "\\text{CNT\\_DETECT} + a_1 * b_2 * c_3",
      "\\text{Freq} = x\\_1",
    ]);

    // 3. Currency pairs (`$5 和 $10`) and escaped `\$100` never produce math nodes
    let currencyMathCount = 0;
    doc.child(2).forEach((child) => {
      if (child.type === emdeSchema.nodes.math_inline) currencyMathCount++;
    });
    expect(currencyMathCount).toBe(0);
    expect(doc.child(2).textContent).toContain("$5 和 $10");
    expect(doc.child(2).textContent).toContain("$100");

    // 4. Untouched single-line `$$ ... $$` round-trips byte-for-byte
    expect(serializeDocToMarkdown(doc, ctx)).toBe(src);
  });

  it("resolves cross-block CommonMark reference links across $$ math and HTML comments", () => {
    const src = [
      "查看 [STM32 手册][rm0090] 了解定时器。",
      "",
      "$$",
      "f_{PWM} = \\frac{f_{CLK}}{(PSC + 1)(ARR + 1)}",
      "$$",
      "",
      "<!-- emde:note reference below -->",
      "",
      "[rm0090]: https://www.st.com/resource/en/reference_manual/rm0090.pdf \"RM0090\"",
    ].join("\n");

    const { doc, ctx } = parseMarkdownToDoc(src);
    const p0 = doc.child(0);
    let foundHref: string | null = null;
    p0.forEach((child) => {
      const link = child.marks.find((m) => m.type === emdeSchema.marks.link);
      if (link) foundHref = String(link.attrs.href);
    });
    expect(foundHref).toBe("https://www.st.com/resource/en/reference_manual/rm0090.pdf");
    expect(doc.child(1).type.name).toBe("math_block");
    expect(doc.child(2).type.name).toBe("html_comment");
    expect(serializeDocToMarkdown(doc, ctx)).toBe(src);
  });

  it("dynamically expands code fences and inline code backticks when content contains backticks", () => {
    const nestedFenceBody = "示例：\n```c\nint x = 1;\n```\n结束";
    const codeNode = emdeSchema.nodes.code_block.create(
      { language: "markdown", info: "markdown", fence: "```", live: false },
      [emdeSchema.text(nestedFenceBody)]
    );
    const mdFence = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [codeNode]));
    expect(mdFence.startsWith("````markdown\n")).toBe(true);
    expect(mdFence.endsWith("\n````")).toBe(true);
    const reparsedFence = parseMarkdownToDoc(mdFence).doc;
    expect(reparsedFence.child(0).type.name).toBe("code_block");
    expect(reparsedFence.child(0).textContent).toBe(nestedFenceBody);

    // Inline code containing backticks or edge backticks uses CommonMark §6.1 multi-backtick + space padding
    const codeMark = emdeSchema.marks.code.create();
    const p = emdeSchema.nodes.paragraph.create(null, [
      emdeSchema.text("使用 "),
      emdeSchema.text("`foo`", [codeMark]),
      emdeSchema.text(" 和 "),
      emdeSchema.text("a `` b", [codeMark]),
    ]);
    const mdInline = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [p]));
    expect(mdInline).toBe("使用 `` `foo` `` 和 ```a `` b```");
    const reparsedInline = parseMarkdownToDoc(mdInline).doc;
    expect(reparsedInline.child(0).textContent).toBe("使用 `foo` 和 a `` b");
  });

  it("merges adjacent inline marks cleanly and escapes table pipes without corrupting code or math", () => {
    const strong = emdeSchema.marks.strong.create();
    const code = emdeSchema.marks.code.create();
    const highlight = emdeSchema.marks.highlight.create();
    const link = emdeSchema.marks.link.create({ href: "https://example.com" });

    // Adjacent bold text + bold code + bold text should emit one **...** wrapper, not split delimiters
    const mergedP = emdeSchema.nodes.paragraph.create(null, [
      emdeSchema.text("启用 ", [strong]),
      emdeSchema.text("UART1", [strong, code]),
      emdeSchema.text(" 外设，范围 ", [strong]),
      emdeSchema.text("≤ 40,000 ms", [highlight, code]),
      emdeSchema.text(" (40s)", [highlight]),
      emdeSchema.text(" 查看 "),
      emdeSchema.text("手册 ", [link, strong]),
      emdeSchema.text("RM0090", [link, code]),
    ]);
    const mergedMd = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [mergedP]));
    expect(mergedMd).toBe(
      "**启用 `UART1` 外设，范围** ==`≤ 40,000 ms` (40s)== 查看 [**手册** `RM0090`](https://example.com)"
    );
    const reparsedMerged = parseMarkdownToDoc(mergedMd).doc;
    expect(reparsedMerged.child(0).textContent).toBe(mergedP.textContent);

    // Table cell with inline code `a | b`, inline math $|x|$, and plain `A | B` must survive full round-trip
    const cellWithPipes = emdeSchema.nodes.table_cell.create(null, [
      emdeSchema.nodes.paragraph.create(null, [
        emdeSchema.text("a | b", [code]),
        emdeSchema.text(" 与 "),
        emdeSchema.nodes.math_inline.create({ latex: "|x|" }),
        emdeSchema.text(" 或 A | B"),
      ]),
    ]);
    const tableNode = emdeSchema.nodes.table.create(null, [
      emdeSchema.nodes.table_row.create(null, [
        emdeSchema.nodes.table_header.create(null, [
          emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("表达式")]),
        ]),
        emdeSchema.nodes.table_header.create(null, [
          emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("说明")]),
        ]),
      ]),
      emdeSchema.nodes.table_row.create(null, [
        cellWithPipes,
        emdeSchema.nodes.table_cell.create(null, [
          emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("正常")]),
        ]),
      ]),
    ]);
    const tableMd = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [tableNode]));
    expect(tableMd.split("\n")).toHaveLength(3);
    const reparsedTable = parseMarkdownToDoc(tableMd).doc.child(0);
    expect(reparsedTable.type.name).toBe("table");
    const row1 = reparsedTable.child(1);
    expect(row1.childCount).toBe(2);
    expect(row1.child(0).textContent).toContain("a | b");
    expect(row1.child(0).textContent).toContain("A | B");
    let parsedMathLatex: string | null = null;
    row1.child(0).descendants((n) => {
      if (n.type === emdeSchema.nodes.math_inline) parsedMathLatex = String(n.attrs.latex);
    });
    expect(parsedMathLatex).toBe("|x|");
    expect(row1.child(1).textContent).toBe("正常");
  });

  it("recovers byte-exact original Markdown after editing a block and reverting its content", () => {
    const src = "* 第一项（原始星号列表）\n* 第二项\n";
    const { doc, ctx } = parseMarkdownToDoc(src);
    const origList = doc.child(0);
    expect(origList.attrs.rawId).not.toBeNull();

    // Clone list node keeping its rawId (simulating ProseMirror editing and undoing back to exact text)
    const editedItem = emdeSchema.nodes.list_item.create(null, [
      emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("第一项（已修改）")]),
    ]);
    const editedList = origList.type.create(origList.attrs, [editedItem, origList.child(1)]);
    const editedOut = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [editedList]), ctx);
    expect(editedOut).not.toBe(src);
    expect(editedOut).toContain("第一项（已修改）");

    // Recreate a fresh node instance with identical structure and rawId (simulating undo recreating PM node)
    const revertedList = origList.type.create(origList.attrs, [
      emdeSchema.nodes.list_item.create(null, [
        emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("第一项（原始星号列表）")]),
      ]),
      emdeSchema.nodes.list_item.create(null, [
        emdeSchema.nodes.paragraph.create(null, [emdeSchema.text("第二项")]),
      ]),
    ]);
    expect(serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [revertedList]), ctx)).toBe(src);
  });

  it("escapes paired ^sup^ / ~sub~ and leading block syntax in freshly serialized paragraphs", () => {
    const p1 = emdeSchema.nodes.paragraph.create(null, [
      emdeSchema.text("范围 100 ms ~ 10,000 ms，按位 ~0x0F 与 2^32，但 H~2~O 和 x^2^ 需转义"),
    ]);
    const md1 = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [p1]));
    expect(md1).toContain("100 ms ~ 10,000 ms");
    expect(md1).toContain("~0x0F");
    expect(md1).toContain("2^32");
    expect(md1).toContain("H\\~2\\~O");
    expect(md1).toContain("x\\^2\\^");
    expect(parseMarkdownToDoc(md1).doc.child(0).textContent).toBe(p1.textContent);

    const blockTriggers = [
      "# 不是标题",
      "> 不是引用",
      "- 不是列表",
      "1. 不是有序列表",
      "---",
    ];
    for (const text of blockTriggers) {
      const para = emdeSchema.nodes.paragraph.create(null, [emdeSchema.text(text)]);
      const serialized = serializeDocToMarkdown(emdeSchema.nodes.doc.create(null, [para]));
      const reparsed = parseMarkdownToDoc(serialized).doc;
      expect(reparsed.childCount).toBe(1);
      expect(reparsed.child(0).type.name).toBe("paragraph");
      expect(reparsed.child(0).textContent).toBe(text);
    }
  });
});
