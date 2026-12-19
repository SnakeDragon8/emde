import { describe, expect, it } from "vitest";
import {
  findHeadingPosByFragment,
  resolveMarkdownLinkTarget,
  slugifyHeading,
} from "@/utils/linkTarget";

describe("Markdown link target resolution", () => {
  it("resolves workspace-relative files, sibling paths, source files, and fragments", () => {
    expect(resolveMarkdownLinkTarget("README.md", "./docs/01-foc-architecture.md")).toEqual({
      kind: "file",
      relPath: "docs/01-foc-architecture.md",
      fragment: null,
    });

    expect(
      resolveMarkdownLinkTarget("docs/01-foc-architecture.md", "../firmware/Core/Src/foc_core.c")
    ).toEqual({
      kind: "file",
      relPath: "firmware/Core/Src/foc_core.c",
      fragment: null,
    });

    expect(
      resolveMarkdownLinkTarget("README.md", "./docs/01-foc-architecture.md#20%20kHz")
    ).toEqual({
      kind: "file",
      relPath: "docs/01-foc-architecture.md",
      fragment: "20 kHz",
    });

    expect(resolveMarkdownLinkTarget("docs/a.md", "/README.md")).toEqual({
      kind: "file",
      relPath: "README.md",
      fragment: null,
    });
  });

  it("handles same-document anchors, safe external URLs, and rejects unsafe or escaping targets", () => {
    expect(resolveMarkdownLinkTarget("README.md", "#%E6%96%87%E6%A1%A3%E5%AF%BC%E8%88%AA")).toEqual({
      kind: "anchor",
      fragment: "文档导航",
    });

    expect(resolveMarkdownLinkTarget("README.md", "https://example.com/stm32")).toEqual({
      kind: "external",
      url: "https://example.com/stm32",
    });

    expect(resolveMarkdownLinkTarget("README.md", "mailto:dev@example.com")).toEqual({
      kind: "external",
      url: "mailto:dev@example.com",
    });

    expect(resolveMarkdownLinkTarget("README.md", "javascript:alert(1)")).toBeNull();
    expect(resolveMarkdownLinkTarget("README.md", "data:text/html,hi")).toBeNull();
    expect(resolveMarkdownLinkTarget("README.md", "file:///C:/Windows/win.ini")).toBeNull();
    expect(resolveMarkdownLinkTarget("docs/a.md", "../../outside.md")).toBeNull();
  });

  it("matches CJK and English heading fragments cleanly", () => {
    const headings = [
      { pos: 10, text: "文档导航" },
      { pos: 80, text: "2. 20 kHz 电流环核心实现" },
      { pos: 160, text: "概述" },
      { pos: 240, text: "概述" },
    ];
    expect(slugifyHeading("2. 20 kHz 电流环核心实现")).toBe("2-20-khz-电流环核心实现");
    expect(findHeadingPosByFragment(headings, "文档导航")).toBe(10);
    expect(findHeadingPosByFragment(headings, "2-20-khz-电流环核心实现")).toBe(80);
    expect(findHeadingPosByFragment(headings, "概述-1")).toBe(240);
    expect(findHeadingPosByFragment(headings, "电流环")).toBe(80);
    expect(findHeadingPosByFragment(headings, "不存在的标题")).toBeNull();
  });
});
