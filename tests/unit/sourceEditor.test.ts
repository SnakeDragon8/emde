import { fileLanguage } from "@/services/fileLanguage";
import { redo, undo } from "@codemirror/commands";
import type { SourceEditorHandle, SourceHistories } from "@/editor/SourceEditor";
import { bridge } from "@/services/bridge";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import { SourceEditor } from "@/editor/SourceEditor";
import type { ContextMenuEntry } from "@/types/emde";
import * as clipboard from "@/utils/copyFeedback";

it("opens Windows Markdown without marking it dirty and preserves line endings across edits and reloads", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onChange = vi.fn();
  const onScroller = vi.fn();
  const render = (value: string) => act(() => {
    root.render(createElement(SourceEditor, { docKey: "file.md", value, onChange, onScroller }));
  });
  try {
    render("# 中文\r\n\r\ntext\r\n");
    expect(onChange).not.toHaveBeenCalled();
    const view = EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
    act(() => view.dispatch({ changes: { from: 4, insert: "!" } }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("# 中文!\r\n\r\ntext\r\n");
    const edited = view.state.doc;
    render(onChange.mock.calls[0][0]);
    expect(view.state.doc).toBe(edited);
    render("# Mixed\r\n\nexternal update");
    expect(onChange).toHaveBeenCalledTimes(1);
    render("# New\n\ntext");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(view.state.doc.toString()).toBe("# New\n\ntext");
    act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: "?" } }));
    expect(onChange).toHaveBeenLastCalledWith("# New\n\ntext?");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("places the source caret just after multiline Windows clipboard text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onChange = vi.fn();
  const read = vi.spyOn(clipboard, "readClipboardSafe").mockResolvedValue("一\r\n二");
  let menu: ContextMenuEntry[] = [];
  try {
    act(() => {
      root.render(createElement(SourceEditor, {
        docKey: "paste.md", value: "# 标题\r\n内容", onChange, onScroller: vi.fn(),
        onOpenContextMenu: (_x, _y, actions) => { menu = actions; },
      }));
    });
    const content = host.querySelector<HTMLElement>(".cm-content")!;
    const view = EditorView.findFromDOM(content)!;
    content.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await act(async () => {
      const strip = menu.find((entry) => entry.kind === "icon-row" && entry.id === "edit-strip");
      const pasteBtn =
        strip && strip.kind === "icon-row"
          ? strip.buttons.find((btn) => btn.id === "edit-paste")
          : undefined;
      pasteBtn!.run();
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("一\r\n二# 标题\r\n内容");
    expect(view.state.selection.main.head).toBe("一\n二".length);
  } finally {
    act(() => root.unmount());
    read.mockRestore();
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("routes by filename and suffix without guessing Markdown from file contents", () => {
  const expected = {
    "README.MD": "markdown", "a.markdown": "markdown", "a.c": "c", "a.h": "c", "a.cpp": "cpp",
    "a.hpp": "cpp", "a.rs": "rust", "a.py": "python", "a.sh": "bash", "a.json": "json",
    "a.yml": "yaml", "a.yaml": "yaml", "a.toml": "toml", "lib/CMakeLists.txt": "cmake",
    "arm.cmake": "cmake", "startup.S": "asm", "a.s": "asm", "a.asm": "asm", "flash.ld": "ld",
    "dir\\Makefile": "make", "a.cfg": "ini", "board.txt": "text", "unknown": "text",
  };
  for (const [path, language] of Object.entries(expected)) expect(fileLanguage(path)).toBe(language);
});

it("keeps mixed separators, undo and search local to the original source tab", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onChange = vi.fn();
  const onScroller = vi.fn();
  const histories: SourceHistories = new Map();
  const editorRef = { current: null as SourceEditorHandle | null };
  const render = (docKey: string, value: string) => act(() => {
    root.render(createElement(SourceEditor, { docKey, value, onChange, onScroller, editorRef, histories }));
  });
  const cm = () => EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
  try {
    const original = "/* *p* */\r\nint *ptr;\nint *ptr;\r\n";
    render("pins.c", original);
    expect(editorRef.current?.replaceAll("ptr", "port")).toBe(2);
    const changed = original.replaceAll("ptr", "port");
    expect(onChange).toHaveBeenLastCalledWith(changed);
    render("pins.h", "int *ptr;");
    expect(undo(cm())).toBe(false);
    render("pins.c", changed);
    expect(undo(cm())).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(original);
    expect(redo(cm())).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(changed);
    cm().dispatch({ changes: { from: 0, to: cm().state.doc.line(3).from } });
    expect(onChange).toHaveBeenLastCalledWith("int *port;\r\n");
    undo(cm());
    expect(onChange).toHaveBeenLastCalledWith(changed);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("uses live source paths for semantic queries and matching print and editor lines", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const editorRef = { current: null as SourceEditorHandle | null };
  const onFindReferences = vi.fn();
  const analyze = vi.spyOn(bridge, "analyzeCodeSemantics").mockResolvedValue({
    inactiveRegions: [{ startLine: 3, endLine: 3, condition: "#if 0" }],
    structLayouts: [],
    engineMode: "static-fallback",
  });
  const syntax = vi.spyOn(bridge, "analyzeCodeSyntax").mockResolvedValue({
    spans: [{ startByte: 0, endByte: 3, kind: "builtin-type" }],
    folds: [],
  });
  const docKey = "src/board.c";
  const value = "int count;\r\n#if 0\r\nint *off;\r\n#endif";
  try {
    act(() => root.render(createElement(SourceEditor, {
      docKey, value, editorRef, onScroller: vi.fn(), onChange: vi.fn(), onFindReferences,
      f8Highlights: [{ term: "count", colorIndex: 3 }],
    })));
    const content = host.querySelector<HTMLElement>(".cm-content")!;
    const cm = EditorView.findFromDOM(content)!;
    cm.dispatch({ selection: { anchor: 6 } });
    content.dispatchEvent(new KeyboardEvent("keydown", { key: "F12", shiftKey: true, bubbles: true }));
    expect(onFindReferences).toHaveBeenCalledWith({
      symbol: "count", origin: { path: docKey, line: 1, col: 5 },
    });
    expect(host.querySelector(".emde-f8-color-3")?.textContent).toBe("count");
    await editorRef.current?.preparePrint();
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({
      code: value.replaceAll("\r\n", "\n"), language: "c", relPath: docKey, allowClangd: true,
    }), expect.any(Function));
    editorRef.current?.setPrint(true);
    expect(host.querySelector(".emde-print-line.emde-inactive-line")?.textContent).toContain("int *off;");
    expect(host.querySelector(".emde-print-code .emde-ts-builtin-type")).toBeTruthy();
    editorRef.current?.setPrint(false);
    expect(host.querySelector(".emde-print-source")).toBeNull();
  } finally {
    analyze.mockRestore();
    syntax.mockRestore();
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
