import { describe, expect, it } from "vitest";
import { parseImageFragment, parseMarkdownToDoc, serializeDocToMarkdown } from "@/editor/markdownRoundtrip";
import {
  formatPdfFragmentSrc,
  formatPdfLinkPathForDoc,
  resolvePdfWorkspacePath,
} from "@/services/pdfRuntime";

describe("Phase 4.2 Datasheet PDF slice contracts", () => {
  it("round-trips standalone PDF slice embeds through diagram_embed losslessly", () => {
    const md = "![TIM1 计数器时序](../datasheets/STM32F407_Excerpt.pdf#page=1&rect=60,120,940,520)\n";
    const { doc, ctx } = parseMarkdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("diagram_embed");
    expect(doc.firstChild?.attrs.src).toBe("../datasheets/STM32F407_Excerpt.pdf#page=1&rect=60,120,940,520");
    expect(serializeDocToMarkdown(doc, ctx)).toBe(md);
  });

  it("parses and formats normalized PDF crop fragments and workspace-relative paths", () => {
    const route = parseImageFragment("../datasheets/STM32F407_Excerpt.pdf#page=2&rect=80,150,920,480");
    expect(route.kind).toBe("pdf_crop");
    if (route.kind === "pdf_crop") {
      expect(route.page).toBe(2);
      expect(route.rect).toEqual([80, 150, 920, 480]);
    }
    expect(formatPdfFragmentSrc("../datasheets/RM.pdf", 42, [10.4, 20.6, 900.2, 480.8])).toBe(
      "../datasheets/RM.pdf#page=42&rect=10,21,900,481"
    );
    expect(resolvePdfWorkspacePath("docs/07-hw.md", "../datasheets/STM32F407_Excerpt.pdf#page=1")).toBe(
      "datasheets/STM32F407_Excerpt.pdf"
    );
    // Relative path calculation for one-click excerpt & page-link insertion from nested Markdown docs
    expect(formatPdfLinkPathForDoc("docs/07-hw.md", "datasheets/STM32F407_Excerpt.pdf")).toBe(
      "../datasheets/STM32F407_Excerpt.pdf"
    );
    expect(formatPdfLinkPathForDoc("docs/vol1/02-timer.md", "datasheets/RM0090.pdf")).toBe(
      "../../datasheets/RM0090.pdf"
    );
    expect(formatPdfLinkPathForDoc("README.md", "datasheets/RM0090.pdf")).toBe(
      "datasheets/RM0090.pdf"
    );
  });
});
