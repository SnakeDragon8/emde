// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { DOMParser as PMDOMParser, DOMSerializer } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import {
  getCodeBlockPlugin,
  getPluginInsertItems,
  getPluginLangPresets,
  getPluginSlashItems,
  getPluginTemplateByInsertKind,
  getPluginTemplateBySlashId,
  registerCodeBlockPlugin,
  unregisterCodeBlockPlugin,
} from "@/codeblock/codeBlockPlugins";
import { matchLanguagePresets } from "@/codeblock/langPicker";
import { filterSlashItems } from "@/editor/SlashMenu";
import {
  parseImageFragment,
  parseMarkdownToDoc,
  serializeDocToMarkdown,
} from "@/editor/markdownRoundtrip";
import { emdeSchema } from "@/editor/schema";
import { selectCurrentWord } from "@/editor/typoraKeymap";
import {
  registerSelectionInspector,
  resolveInspectorView,
} from "@/layout/inspector/panelRegistry";
import { mountScrollPassthroughHost } from "@/viewers/scrollPassthroughHost";
import {
  hasBlockingOverlay,
  registerBlockingOverlay,
} from "@/utils/overlayBus";

describe("Phase 3 pluggable frontend skeleton", () => {
  it("drives SlashMenu, langPicker, Insert templates, and plugin lookup from CodeBlockPluginRegistry", () => {
    expect(getCodeBlockPlugin("html")?.id).toBe("html-sandbox");
    expect(getCodeBlockPlugin("svg")?.id).toBe("html-sandbox");
    expect(getCodeBlockPlugin("mermaid")?.id).toBe("mermaid");
    expect(getCodeBlockPlugin("mmd")?.id).toBe("mermaid");
    expect(getCodeBlockPlugin("c")).toBeNull();

    // Register a custom dynamic viewer plugin and verify zero-hardcode fan-out
    registerCodeBlockPlugin({
      id: "phase3-test-custom",
      languages: ["hwcustom", "hwcustomdiff"],
      defaultPreview: ({ hasContent }) => hasContent,
      usesScrollPassthrough: true,
      mountViewer: () => ({ destroy: () => {} }),
      slashItem: {
        id: "hwcustom",
        label: "自定义硬件检视",
        keywords: ["hwcustom", "bytes"],
        hint: "hwcustom",
        iconKind: "hex",
      },
      insertItem: {
        kind: "hwcustom_view",
        label: "自定义硬件块",
      },
      langPresets: [{ info: "hwcustom", aliases: ["hwcustomdiff"] }],
      defaultTemplate: {
        language: "hwcustom",
        info: "hwcustom",
        live: true,
        code: "00 01 02 03",
      },
    });

    try {
      expect(getCodeBlockPlugin("hwcustom")?.id).toBe("phase3-test-custom");
      expect(getCodeBlockPlugin("hwcustomdiff")?.usesScrollPassthrough).toBe(true);
      expect(getPluginSlashItems().some((i) => i.id === "hwcustom")).toBe(true);
      expect(filterSlashItems("hwcustom").some((i) => i.id === "hwcustom")).toBe(true);
      expect(getPluginInsertItems().some((i) => i.kind === "hwcustom_view")).toBe(true);
      expect(getPluginLangPresets().some((p) => p.info === "hwcustom")).toBe(true);
      expect(matchLanguagePresets("hwcustomdiff")[0]?.info).toBe("hwcustom");
      expect(getPluginTemplateBySlashId("hwcustom")?.code).toBe("00 01 02 03");
      expect(getPluginTemplateByInsertKind("hwcustom_view")?.language).toBe("hwcustom");
    } finally {
      expect(unregisterCodeBlockPlugin("phase3-test-custom")).toBe(true);
      expect(getCodeBlockPlugin("hwcustom")).toBeNull();
    }
  });

  it("routes all image #fragment protocols cleanly through parseImageFragment", () => {
    expect(parseImageFragment("./fig.png#emde=diagram_1.emde.html")).toEqual({
      kind: "diagram",
      baseSrc: "./fig.png",
      emdeFile: "diagram_1.emde.html",
      rawFragment: "emde=diagram_1.emde.html",
    });

    expect(parseImageFragment("./board.png#emde-ann=board.emde.ann.json")).toEqual({
      kind: "annotation",
      baseSrc: "./board.png",
      annFile: "board.emde.ann.json",
      rawFragment: "emde-ann=board.emde.ann.json",
    });

    expect(parseImageFragment("./sch.svg#emde-eda=U1:PA9")).toEqual({
      kind: "eda",
      baseSrc: "./sch.svg",
      edaRef: "U1:PA9",
      rawFragment: "emde-eda=U1:PA9",
    });

    expect(parseImageFragment("./stm32.pdf#page=42&rect=10,20,300,180")).toEqual({
      kind: "pdf_crop",
      baseSrc: "./stm32.pdf",
      page: 42,
      rect: [10, 20, 300, 180],
      rawFragment: "page=42&rect=10,20,300,180",
    });

    expect(parseImageFragment("./plain.png#gh-dark-mode-only")).toEqual({
      kind: "plain",
      baseSrc: "./plain.png",
      rawFragment: "gh-dark-mode-only",
    });

    expect(parseImageFragment("./plain.png")).toEqual({
      kind: "plain",
      baseSrc: "./plain.png",
      rawFragment: null,
    });
  });

  it("resolves RightInspector workbench tabs and selection-driven views deterministically", () => {
    expect(
      resolveInspectorView({
        viewMode: "proofread",
        activeTab: "context",
        hasContext: true,
        hasStruct: true,
        hasReferences: true,
        proofreadCount: 3,
        selection: { kind: "none" },
      })
    ).toMatchObject({ mode: "proofread", title: "校对 · 3" });

    const tabRes = resolveInspectorView({
      viewMode: "read",
      activeTab: "struct",
      hasContext: true,
      hasStruct: true,
      hasReferences: false,
      proofreadCount: 0,
      selection: { kind: "none" },
    });
    expect(tabRes.mode).toBe("tab");
    if (tabRes.mode === "tab") {
      expect(tabRes.tab).toBe("struct");
      expect(tabRes.visibleTabs.map((t) => t.id)).toEqual(["context", "struct"]);
    }

    const annRes = resolveInspectorView({
      viewMode: "read",
      activeTab: "context",
      hasContext: false,
      hasStruct: false,
      hasReferences: false,
      proofreadCount: 0,
      selection: {
        kind: "annotation",
        pos: 4,
        src: "board.png#emde-ann=board.emde.ann.json",
        annFile: "board.emde.ann.json",
        layerCount: 2,
      },
    });
    expect(annRes).toMatchObject({
      mode: "selection",
      kind: "annotation",
      title: "图注侧车",
    });

    const hexRes = resolveInspectorView({
      viewMode: "read",
      activeTab: "context",
      hasContext: false,
      hasStruct: false,
      hasReferences: false,
      proofreadCount: 0,
      selection: { kind: "hex", pos: 1, label: "CAN Frame", byteLength: 64 },
    });
    expect(hexRes).toMatchObject({ mode: "selection", kind: "hex", title: "字节流解析" });

    // Custom selection inspector registration overrides cleanly
    registerSelectionInspector({
      kind: "svd",
      title: "SVD 外设",
      render: () => null,
    });
    const svdRes = resolveInspectorView({
      viewMode: "read",
      activeTab: "context",
      hasContext: false,
      hasStruct: false,
      hasReferences: false,
      proofreadCount: 0,
      selection: { kind: "svd", peripheral: "USART1", register: "CR1" },
    });
    expect(svdRes).toMatchObject({ mode: "selection", kind: "svd", title: "SVD 外设" });
  });

  it("enforces ScrollPassthroughHost click-to-activate and LIFO overlayBus Escape stack", () => {
    const hostContainer = document.createElement("div");
    const content = document.createElement("div");
    const escBtn = document.createElement("button");
    document.body.appendChild(hostContainer);

    const activeTransitions: boolean[] = [];
    const handle = mountScrollPassthroughHost({
      container: hostContainer,
      content,
      overlayId: "test-passthrough-1",
      escBtn,
      onActiveChange: (active) => activeTransitions.push(active),
    });

    const shield = handle.wrap.querySelector<HTMLElement>(".emde-passthrough-shield")!;
    expect(handle.isActive()).toBe(false);
    expect(escBtn.style.display).toBe("");

    shield.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handle.isActive()).toBe(true);
    expect(escBtn.style.display).toBe("inline-flex");
    expect(hasBlockingOverlay()).toBe(true);

    // Push a higher overlay (e.g. context menu) on top: first Escape dismisses ONLY top overlay
    let topClosed = false;
    const releaseTop = registerBlockingOverlay("top-menu", {
      onEscape: () => {
        topClosed = true;
        releaseTop();
      },
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(topClosed).toBe(true);
    expect(handle.isActive()).toBe(true);

    // Second Escape deactivates the passthrough host
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(handle.isActive()).toBe(false);
    expect(escBtn.style.display).toBe("none");
    expect(activeTransitions).toEqual([true, false]);

    handle.destroy();
    hostContainer.remove();
  });

  it("preserves attributes on schema parseDOM roundtrip and isolates RoundtripContext rawOrigins per doc", () => {
    const md = [
      "---",
      "title: Board Spec",
      "---",
      "",
      '<!-- emde:src="src/uart.c" lines="1-4" -->',
      "",
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "| Reg | Offset |",
      "| :--- | ---: |",
      "| CR1 | 0x00 |",
      "",
      "![Block](assets/b.png#emde=b.emde.html)",
      "",
    ].join("\n");

    const { doc, ctx } = parseMarkdownToDoc(md);
    const serializer = DOMSerializer.fromSchema(emdeSchema);
    const container = document.createElement("div");
    container.appendChild(serializer.serializeFragment(doc.content));

    const reparsed = PMDOMParser.fromSchema(emdeSchema).parse(container);
    expect(reparsed.child(0).type.name).toBe("frontmatter");
    expect(reparsed.child(0).attrs.content).toBe("title: Board Spec");
    expect(reparsed.child(1).type.name).toBe("html_comment");
    expect(reparsed.child(1).attrs.content).toContain("src/uart.c");

    const list = reparsed.child(2);
    expect(list.child(0).attrs.checked).toBe(true);
    expect(list.child(1).attrs.checked).toBe(false);

    const table = reparsed.child(3);
    expect(table.child(0).child(0).attrs.align).toBe("left");
    expect(table.child(0).child(1).attrs.align).toBe("right");

    const diagram = reparsed.child(4);
    expect(diagram.type.name).toBe("diagram_embed");
    expect(diagram.attrs.emdeFile).toBe("b.emde.html");
    expect(diagram.attrs.src).toBe("assets/b.png#emde=b.emde.html");

    // Per-document rawOrigins isolation: second parse creates an independent Map
    const second = parseMarkdownToDoc("# Separate Doc\n\nBody\n");
    expect(ctx.rawOrigins).toBeDefined();
    expect(second.ctx.rawOrigins).toBeDefined();
    expect(ctx.rawOrigins).not.toBe(second.ctx.rawOrigins);
    expect(serializeDocToMarkdown(doc, ctx)).toBe(md);
  });

  it("keeps selectCurrentWord aligned after inline atomic math nodes", () => {
    const para = emdeSchema.nodes.paragraph.create(null, [
      emdeSchema.text("Calc "),
      emdeSchema.nodes.math_inline.create({ latex: "a+b" }),
      emdeSchema.text(" UART_Init done"),
    ]);
    const doc = emdeSchema.nodes.doc.create(null, [para]);
    // Pos layout inside paragraph (starts at 1):
    // "Calc " -> 1..6, math_inline (size 1) -> 6..7, " UART_Init done" -> 7..22
    // Place cursor inside "UART_Init" at pos 10
    const state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, 10),
    });
    let nextState = state;
    const ok = selectCurrentWord(state, (tr) => {
      nextState = state.apply(tr);
    });
    expect(ok).toBe(true);
    expect(
      nextState.doc.textBetween(nextState.selection.from, nextState.selection.to)
    ).toBe("UART_Init");
  });
});
