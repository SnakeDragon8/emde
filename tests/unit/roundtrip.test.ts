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
});
